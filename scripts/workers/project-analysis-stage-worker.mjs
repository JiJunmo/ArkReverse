#!/usr/bin/env node
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, lstat, mkdir, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  analyzeBytecodeCfgShardSet,
  analyzeRawAbcShardSet,
  doctorAbcProfile,
  readAbcHeader,
} from "../../packages/abckit/dist/src/index.js";
import { inspectPackage } from "../../packages/ingest/dist/src/index.js";
import { buildRawSirShardSet, validateRawSirShardFiles } from "../../packages/sir/dist/src/index.js";

const execFileAsync = promisify(execFile);
const workspace = resolve(fileURLToPath(new URL("../..", import.meta.url)));

class StageWorkerError extends Error {
  constructor(code, message, retryable) { super(message); this.code = code; this.retryable = retryable; }
}

const request = parseRequest(process.argv[2]);
const attemptId = safeId(process.argv[3] ?? randomUUID(), "attempt ID");
const projectRoot = resolve(requiredText(request.projectRoot, "projectRoot"));
const stage = requiredText(request.stage, "stage");
await assertDirectory(projectRoot);

const cancellation = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => cancellation.abort(new Error(`Analysis worker received ${signal}`)));
}

try {
  const result = stage === "inspect" ? await inspectStage()
    : stage === "profile" ? await profileStage()
    : stage === "raw" || stage === "raw-graph" ? await rawStage()
    : stage === "cfg" ? await cfgStage()
    : stage === "application-cfg" ? await applicationCfgStage()
    : stage === "sir" ? await sirStage()
    : stage === "module-bindings" ? await moduleBindingsStage()
    : stage === "recovery-context" ? await recoveryContextStage()
    : stage === "source" ? await sourceStage()
    : stage === "index" ? await indexStage()
    : (() => { throw new StageWorkerError("UNSUPPORTED_STAGE", `Unsupported project analysis stage: ${stage}`, false); })();
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  const failure = error instanceof StageWorkerError
    ? { code: error.code, message: error.message, retryable: error.retryable }
    : { code: cancellation.signal.aborted ? "WORKER_CANCELLED" : "STAGE_EXECUTION_FAILED",
      message: error instanceof Error ? error.message : String(error), retryable: !cancellation.signal.aborted };
  process.stderr.write(`ARKREVERSE_WORKER_ERROR ${JSON.stringify(failure)}\n`);
  process.exitCode = 1;
}

async function inspectStage() {
  const inputPath = contained(requiredText(request.inputPath, "inputPath"));
  const inputKind = requiredText(request.inputKind, "inputKind");
  const sourceName = requiredText(request.sourceName, "sourceName");
  if (inputKind === "abc") {
    const [header, info] = await Promise.all([readAbcHeader(inputPath), lstat(inputPath)]);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("ABC project input is not a regular file");
    return { schemaVersion: 1, kind: "project-inspection", inputKind, packageKind: "abc",
      package: { kind: "abc", sourceName, size: info.size, abcVersion: header.versionText,
        entryCount: 1, diagnostics: [] },
      abcArtifacts: [{ direct: true, path: sourceName, size: info.size }] };
  }
  if (!["hap", "app", "hsp", "zip"].includes(inputKind)) throw new Error(`Invalid package kind: ${inputKind}`);
  const session = await inspectPackage(inputPath, { packageKind: inputKind });
  const abcArtifacts = session.package.artifacts.flatMap((artifact, ordinal) =>
    artifact.kind === "abc" ? [{ direct: false, ordinal, artifact }] : []);
  return { schemaVersion: 1, kind: "project-inspection", inputKind,
    packageKind: session.package.kind, package: session.package, abcArtifacts };
}

async function profileStage() {
  const inputPath = contained(requiredText(request.inputPath, "inputPath"));
  const profileId = optionalText(request.profileId);
  const report = await doctorAbcProfile(inputPath,
    { ...(profileId === undefined ? {} : { profileId }), requiredBackends: ["raw"] });
  if (report.status !== "ready" || report.resolution.selectedProfileId === null) {
    throw new StageWorkerError("PROFILE_UNAVAILABLE", `暂不支持 ABC ${report.header.versionText}：` +
      "该版本还没有经过独立验证的解析配置。为避免套用错误版本生成不可靠源码，任务已在正式解析前停止。", false);
  }
  return { schemaVersion: 1, kind: "project-profile", abcVersion: report.header.versionText,
    profileId: report.resolution.selectedProfileId, status: "ready", capabilityCounts: report.capabilityCounts };
}

async function rawStage() {
  const inputPath = contained(requiredText(request.inputPath, "inputPath"));
  const rawDirectory = contained(requiredText(request.rawDirectory, "rawDirectory"));
  let raw = await readManifest(rawDirectory, "raw-snapshot-shard-set");
  if (raw === null) {
    raw = await recoverOrCreateShardSet("raw", rawDirectory,
      (temporary, reuseExisting) => analyzeRawAbcShardSet(inputPath, temporary,
        { reuseExisting, timeoutMs: 0, signal: cancellation.signal }));
  } else {
    await removeAttemptDirectories("raw");
  }
  return { schemaVersion: 1, kind: "project-stage-result", stage,
    raw: { snapshotId: raw.snapshotId, status: raw.status, coverage: raw.coverage } };
}

async function cfgStage() {
  const rawDirectory = contained(requiredText(request.rawDirectory, "rawDirectory"));
  const cfgDirectory = contained(requiredText(request.cfgDirectory, "cfgDirectory"));
  let manifest = await readManifest(cfgDirectory, "bytecode-cfg-shard-set");
  if (manifest === null) {
    const raw = await requireManifest(rawDirectory, "raw-snapshot-shard-set");
    const temporary = attemptDirectory("cfg");
    manifest = await analyzeBytecodeCfgShardSet(rawDirectory, temporary, raw, { concurrency: 8 });
    await publishDirectory(temporary, cfgDirectory);
  }
  return { schemaVersion: 1, kind: "project-stage-result", stage,
    snapshotId: manifest.snapshotId, status: manifest.status, coverage: manifest.coverage };
}

async function applicationCfgStage() {
  const output = contained(join(analysisRoot(), "application-cfg.json"));
  if (await exists(output)) {
    const manifest = JSON.parse(await readFile(output, "utf8"));
    return { schemaVersion: 1, kind: "project-stage-result", stage, output: portable(output),
      snapshotId: manifest.snapshotId, status: manifest.status, coverage: manifest.coverage };
  }
  const packageInfo = record(request.package, "package");
  const abcs = array(request.abcs, "abcs").map((item) => record(item, "ABC request"));
  const temporary = `${output}.attempt-${attemptId}`;
  await mkdir(dirname(output), { recursive: true, mode: 0o700 });
  const args = [script("assemble-application-cfg-snapshot.mjs"), "--package-id",
    requiredText(packageInfo.artifactId, "package.artifactId"), "--package-size",
    String(requiredNumber(packageInfo.byteSize, "package.byteSize")), "--package-kind",
    packageInfo.kind === "abc" ? "zip" : requiredText(packageInfo.kind, "package.kind"),
    "--output", temporary];
  for (const abc of abcs) args.push("--abc", requiredText(abc.occurrencePath, "occurrencePath"),
    contained(requiredText(abc.rawDirectory, "rawDirectory")), contained(requiredText(abc.cfgDirectory, "cfgDirectory")));
  const summary = await runNode(args);
  await publishFile(temporary, output);
  return { schemaVersion: 1, kind: "project-stage-result", stage, output: portable(output), summary };
}

async function sirStage() {
  const rawDirectory = contained(requiredText(request.rawDirectory, "rawDirectory"));
  const cfgDirectory = contained(requiredText(request.cfgDirectory, "cfgDirectory"));
  const sirDirectory = contained(requiredText(request.sirDirectory, "sirDirectory"));
  const [raw, cfg] = await Promise.all([
    requireManifest(rawDirectory, "raw-snapshot-shard-set"),
    requireManifest(cfgDirectory, "bytecode-cfg-shard-set"),
  ]);
  const manifest = await buildRawSirShardSet(rawDirectory, cfgDirectory, sirDirectory, raw, cfg,
    { resume: true, concurrency: 8 });
  const errors = await validateRawSirShardFiles(sirDirectory, manifest, { concurrency: 8 });
  if (errors.length > 0) throw new Error(errors.join("; "));
  return { schemaVersion: 1, kind: "project-stage-result", stage,
    snapshotId: manifest.snapshotId, status: manifest.status, storage: manifest.storage,
    coverage: manifest.coverage };
}

async function moduleBindingsStage() {
  const output = contained(requiredText(request.moduleBindingsPath, "moduleBindingsPath"));
  if (await exists(output)) {
    const bindings = JSON.parse(await readFile(output, "utf8"));
    return { schemaVersion: 1, kind: "project-stage-result", stage, output: portable(output),
      moduleBindingsId: bindings.moduleBindingsId, modules: bindings.modules?.length ?? 0 };
  }
  const temporary = `${output}.attempt-${attemptId}`;
  await mkdir(dirname(output), { recursive: true, mode: 0o700 });
  const summary = await runNode([script("extract-module-bindings.mjs"),
    contained(requiredText(request.inputPath, "inputPath")), "--raw-manifest",
    join(contained(requiredText(request.rawDirectory, "rawDirectory")), "manifest.json"), "--output", temporary]);
  await publishFile(temporary, output);
  return { schemaVersion: 1, kind: "project-stage-result", stage, output: portable(output), summary };
}

async function recoveryContextStage() {
  const output = contained(requiredText(request.recoveryContextPath, "recoveryContextPath"));
  let summary = null;
  if (!(await exists(output))) {
    const temporary = `${output}.attempt-${attemptId}`;
    await mkdir(dirname(output), { recursive: true, mode: 0o700 });
    summary = await runNode([script("build-recovery-context.mjs"),
      join(contained(requiredText(request.rawDirectory, "rawDirectory")), "manifest.json"),
      "--sir-manifest", join(contained(requiredText(request.sirDirectory, "sirDirectory")), "manifest.json"),
      "--module-bindings", contained(requiredText(request.moduleBindingsPath, "moduleBindingsPath")),
      "--output", temporary]);
    await publishFile(temporary, output);
  }
  const sourceUnits = contained(requiredText(request.sourceUnitCatalogPath, "sourceUnitCatalogPath"));
  let catalogSummary = null;
  if (!(await exists(sourceUnits))) {
    const temporary = `${sourceUnits}.attempt-${attemptId}`;
    catalogSummary = await runNode([script("build-source-unit-catalog.mjs"),
      join(contained(requiredText(request.rawDirectory, "rawDirectory")), "manifest.json"),
      "--context", output, "--output", temporary]);
    await publishFile(temporary, sourceUnits);
  }
  const [context, catalog] = await Promise.all([
    readFile(output, "utf8").then(JSON.parse),
    readFile(sourceUnits, "utf8").then(JSON.parse),
  ]);
  return { schemaVersion: 1, kind: "project-stage-result", stage, output: portable(output),
    contextId: context.contextId, functions: context.functions?.length ?? 0,
    literalArrays: context.literalArrays?.length ?? 0, summary,
    sourceUnits: { output: portable(sourceUnits), catalogId: catalog.catalogId,
      units: catalog.counts?.sourceUnits ?? 0, classes: catalog.counts?.classes ?? 0,
      functions: catalog.counts?.functions ?? 0, generated: catalogSummary } };
}

async function sourceStage() {
  const output = contained(requiredText(request.sourceDirectory, "sourceDirectory"));
  const summary = await runNode([script("render-javascript-project.mjs"),
    join(contained(requiredText(request.sirDirectory, "sirDirectory")), "manifest.json"),
    "--raw-manifest", join(contained(requiredText(request.rawDirectory, "rawDirectory")), "manifest.json"),
    "--context", contained(requiredText(request.recoveryContextPath, "recoveryContextPath")),
    "--output", output, "--resume", "--concurrency", "4"]);
  return { schemaVersion: 1, kind: "project-stage-result", stage, output: portable(output), summary };
}

async function indexStage() {
  const databasePath = contained(requiredText(request.databasePath, "databasePath"));
  const summaries = [];
  for (const rawAbc of array(request.abcs, "abcs")) {
    const abc = record(rawAbc, "ABC request");
    const rawManifest = join(contained(requiredText(abc.rawDirectory, "rawDirectory")), "manifest.json");
    const sourceManifest = join(contained(requiredText(abc.sourceDirectory, "sourceDirectory")), "manifest.json");
    const raw = await runNode([script("index-raw-shards.mjs"), rawManifest, databasePath, "--resume"]);
    const source = await runNode([script("index-source-mappings.mjs"), sourceManifest, rawManifest, databasePath]);
    summaries.push({ occurrenceId: requiredText(abc.occurrenceId, "occurrenceId"), raw, source });
  }
  return { schemaVersion: 1, kind: "project-stage-result", stage, databasePath: portable(databasePath), summaries };
}

function analysisRoot() {
  const pipelineId = safeId(requiredText(request.pipelineId, "pipelineId"), "pipeline ID");
  return contained(join(projectRoot, "analyses", pipelineId));
}

function attemptDirectory(label) {
  const abcRoot = contained(requiredText(request.abcRoot, "abcRoot"));
  return contained(join(abcRoot, ".attempts", `${label}-${attemptId}`));
}

async function publishDirectory(temporary, destination) {
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  try { await rename(temporary, destination); }
  catch (error) {
    if ((error?.code !== "EEXIST" && error?.code !== "ENOTEMPTY") || !(await exists(join(destination, "manifest.json")))) throw error;
    await rm(temporary, { recursive: true, force: true });
  }
}

async function publishFile(temporary, destination) {
  try { await rename(temporary, destination); }
  catch (error) {
    if (error?.code !== "EEXIST" || !(await exists(destination))) throw error;
    await rm(temporary, { force: true });
  }
}

async function readManifest(directory, expectedKind) {
  try {
    const value = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"));
    if (value?.kind !== expectedKind) throw new Error(`Expected ${expectedKind} in ${directory}`);
    return value;
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function requireManifest(directory, expectedKind) {
  const manifest = await readManifest(directory, expectedKind);
  if (manifest === null) throw new Error(`Missing ${expectedKind} manifest in ${directory}`);
  return manifest;
}

async function runNode(args) {
  const { stdout, stderr } = await execFileAsync(process.execPath, args, {
    encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
    signal: cancellation.signal,
    env: { ...process.env, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "C" },
  });
  if (stderr.length > 0) process.stderr.write(stderr);
  try { return JSON.parse(stdout); }
  catch { throw new Error(`Stage command returned invalid JSON: ${args[0]}`); }
}

function script(name) { return resolve(workspace, "scripts", name); }
function portable(path) { return relative(projectRoot, path).split(sep).join("/"); }
function contained(path) {
  const target = resolve(path); const relation = relative(projectRoot, target);
  if (relation === "" || relation === ".." || relation.startsWith(`..${sep}`)) {
    throw new Error(`Project stage path escapes the project root: ${path}`);
  }
  return target;
}
async function assertDirectory(path) { const info = await lstat(path); if (!info.isDirectory() || info.isSymbolicLink())
  throw new Error(`Project root is not a regular directory: ${path}`); }
async function exists(path) { try { await access(path); return true; } catch { return false; } }
async function recoverOrCreateShardSet(label, destination, operation) {
  const candidates = await attemptDirectories(label);
  for (const candidate of candidates) {
    if (!(await exists(join(candidate, "native-manifest.json")))) continue;
    try {
      const manifest = await operation(candidate, true);
      await publishDirectory(candidate, destination);
      await removeAttemptDirectories(label);
      return manifest;
    } catch (error) {
      if (cancellation.signal.aborted) throw error;
      throw new StageWorkerError("RECOVERY_VALIDATION_FAILED",
        `Cannot validate completed ${label} output ${candidate}: ${error instanceof Error ? error.message : String(error)}`,
        false);
    }
  }
  await removeAttemptDirectories(label);
  const temporary = attemptDirectory(label);
  try {
    const manifest = await operation(temporary, false);
    await publishDirectory(temporary, destination);
    return manifest;
  } catch (error) {
    await rm(temporary, { recursive: true, force: true });
    throw error;
  }
}
async function attemptDirectories(label) {
  const abcRoot = contained(requiredText(request.abcRoot, "abcRoot"));
  const root = contained(join(abcRoot, ".attempts"));
  let entries;
  try { entries = await readdir(root, { withFileTypes: true }); }
  catch (error) { if (error?.code === "ENOENT") return []; throw error; }
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(`${label}-`)) continue;
    const path = contained(join(root, entry.name));
    candidates.push({ path, modifiedAt: (await stat(path)).mtimeMs });
  }
  return candidates.sort((left, right) => right.modifiedAt - left.modifiedAt).map((item) => item.path);
}
async function removeAttemptDirectories(label) {
  for (const path of await attemptDirectories(label)) await rm(path, { recursive: true, force: true });
}
function parseRequest(text) { let value; try { value = JSON.parse(text ?? "{}"); } catch { throw new Error("Worker request is not JSON"); }
  return record(value, "worker request"); }
function record(value, label) { if (typeof value !== "object" || value === null || Array.isArray(value))
  throw new Error(`${label} must be an object`); return value; }
function array(value, label) { if (!Array.isArray(value)) throw new Error(`${label} must be an array`); return value; }
function requiredText(value, label) { if (typeof value !== "string" || value.length === 0) throw new Error(`${label} must be text`); return value; }
function optionalText(value) { return typeof value === "string" && value.length > 0 ? value : undefined; }
function requiredNumber(value, label) { if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${label} must be a non-negative integer`); return value; }
function safeId(value, label) { if (!/^[A-Za-z0-9._-]{1,128}$/.test(value)) throw new Error(`Invalid ${label}`); return value; }
