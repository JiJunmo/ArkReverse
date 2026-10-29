#!/usr/bin/env node
import { createHash } from "node:crypto";
import { appendFile, lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { RawFunctionShardReader } from "../packages/abckit/dist/src/index.js";
import { analyzeSir, buildSirAst, canonicalHash, scheduleSir, structureSir } from "../packages/sir/dist/src/index.js";
import { printJavaScriptApplication } from "../packages/printer/dist/src/index.js";
import { validateRecoveryContextV1 } from "../packages/recover/dist/src/index.js";
import { buildProductionFunctionResultShard } from "../packages/result/dist/src/index.js";

const options = parseArguments(process.argv.slice(2));
const sirManifestPath = resolve(options.sirManifestArgument);
const rawManifestPath = resolve(options.rawManifestArgument);
const contextPath = resolve(options.contextArgument);
const output = resolve(options.outputArgument);
const [sir, raw, context] = await Promise.all([
  readJson(sirManifestPath), readJson(rawManifestPath), readJson(contextPath),
]);
validateInputs(sir, raw, context);
const backendBuildId = canonicalHash({ kind: "javascript-project-backend", version: 2,
  profileId: raw.producer.profileId, parserBuildId: raw.producer.parserBuildId,
  sirBuilder: sir.producer.builder });
const analysisRunKey = canonicalHash({ kind: "javascript-project-analysis-run", version: 2,
  artifactId: sir.artifact.artifactId, rawSnapshotId: raw.snapshotId, sirSnapshotId: sir.snapshotId,
  recoveryContextId: context.contextId, backendBuildId });
const allGroups = buildGroups(raw, sir);
const groups = options.classEntityId === undefined ? allGroups :
  allGroups.filter((group) => group.classEntityId === options.classEntityId);
if (options.classEntityId !== undefined && groups.length === 0)
  throw new Error(`Source class ${options.classEntityId} is absent from the input manifests.`);
await prepareOutput(output, options.resume);
await Promise.all([
  mkdir(resolve(output, "source"), { recursive: true, mode: 0o700 }),
  mkdir(resolve(output, "reports"), { recursive: true, mode: 0o700 }),
  mkdir(resolve(output, "results"), { recursive: true, mode: 0o700 }),
]);

const completedManifest = options.resume ? await readCompletedManifest(output, sir, raw, context, groups.length) : null;
if (completedManifest?.schemaVersion === 2 && completedManifest.analysis?.runKey === analysisRunKey &&
    completedManifest.storage?.results === "results") {
  printResult(completedManifest, output);
  process.exit(0);
}
const upgradingLegacyProject = completedManifest !== null;

const progressPath = resolve(output, "progress.ndjson");
const progressHeader = { schemaVersion: 2, kind: "javascript-source-project-progress",
  sirSnapshotId: sir.snapshotId, rawSnapshotId: raw.snapshotId, recoveryContextId: context.contextId,
  analysisRunKey };
const resumed = options.resume && !upgradingLegacyProject ? await readProgress(progressPath, progressHeader, groups) : [];
if (options.resume) await writeAtomic(progressPath, Buffer.from(`${JSON.stringify(progressHeader)}\n${resumed
  .map((item) => JSON.stringify(item)).join("\n")}${resumed.length === 0 ? "" : "\n"}`));
const completedIds = new Set(resumed.map((item) => item.classEntityId));
const files = [...resumed];
const sirRoot = resolve(dirname(sirManifestPath), sir.storage?.root ?? ".");
const sirReader = new RawFunctionShardReader(sirRoot);
const contextIndex = indexContext(context);
let completedFunctions = resumed.reduce((count, item) => count + item.coverage.functions, 0);
const selectedFunctions = groups.reduce((count, group) => count + group.functions.length, 0);
reportProgress(files.length, groups.length, completedFunctions, selectedFunctions, true);

for (let start = 0; start < groups.length; start += options.concurrency) {
  const pending = groups.slice(start, start + options.concurrency)
    .filter((group) => !completedIds.has(group.classEntityId));
  if (pending.length === 0) continue;
  const batch = await Promise.all(pending.map((group) => renderGroup(group, sirReader, context, contextIndex, output,
    analysisRunKey, backendBuildId)));
  files.push(...batch);
  completedFunctions += batch.reduce((count, item) => count + item.coverage.functions, 0);
  if (options.resume) {
    await appendFile(progressPath, `${batch.map((item) => JSON.stringify(item)).join("\n")}\n`, "utf8");
  }
  reportProgress(files.length, groups.length, completedFunctions, selectedFunctions, false);
}
await sirReader.close();

files.sort((left, right) => compareText(left.sourcePath, right.sourcePath));
const coverage = files.reduce((total, file) => ({
  functions: total.functions + file.coverage.functions,
  emittedFunctions: total.emittedFunctions + file.coverage.emittedFunctions,
  unsupportedFunctions: total.unsupportedFunctions + file.coverage.unsupportedFunctions,
  failedFunctions: total.failedFunctions + file.coverage.failedFunctions,
  operations: total.operations + file.coverage.operations,
  representedOperations: total.representedOperations + file.coverage.representedOperations,
}), { functions: 0, emittedFunctions: 0, unsupportedFunctions: 0, failedFunctions: 0,
  operations: 0, representedOperations: 0 });
const status = coverage.emittedFunctions === coverage.functions ? "complete" :
  coverage.emittedFunctions === 0 ? "none" : "partial";
const mappingCoverage = files.reduce((total, file) => ({
  resultFunctions: total.resultFunctions + file.mappingCoverage.resultFunctions,
  generatedRanges: total.generatedRanges + file.mappingCoverage.generatedRanges,
  originSets: total.originSets + file.mappingCoverage.originSets,
}), { resultFunctions: 0, generatedRanges: 0, originSets: 0 });
const unsigned = { schemaVersion: 2, kind: "javascript-source-project", canonicalization: "canonical-json-v1",
  artifactId: sir.artifact.artifactId, abcVersion: sir.artifact.abcVersion, sirSnapshotId: sir.snapshotId,
  rawSnapshotId: raw.snapshotId, recoveryContextId: context.contextId, status,
  analysis: { runKey: analysisRunKey, backendBuildId },
  storage: { root: ".", source: "source", reports: "reports", results: "results" },
  coverage, mappingCoverage, files };
const manifest = { ...unsigned, projectId: canonicalHash(unsigned) };
await writeAtomic(resolve(output, "manifest.json"), Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`));
if (options.resume) await unlink(progressPath).catch((error) => {
  if (error?.code !== "ENOENT") throw error;
});
printResult(manifest, output);

async function renderGroup(group, sirReader, fullContext, index, outputDirectory, runKey, buildId) {
  const units = []; const failures = []; const programs = []; const excluded = []; const missing = [];
  for (const descriptor of group.functions) {
    let stage = "read"; let program;
    try {
      program = JSON.parse((await sirReader.read(descriptor)).toString("utf8")); programs.push(program);
      if (descriptor.importStatus !== "complete" || descriptor.semantics !== "complete") {
        const failure = unsupportedFunction(descriptor, group.rawFunctionsById.get(descriptor.functionEntityId));
        failures.push(failure); excluded.push({ program, reasons: failure.reasons }); continue;
      }
      stage = "analysis"; const analysis = analyzeSir(program);
      stage = "schedule"; const schedule = scheduleSir(program, analysis);
      stage = "structure"; const structure = structureSir(program, analysis, schedule);
      stage = "ast"; units.push({ program, ast: buildSirAst(program, analysis, schedule, structure) });
    } catch (error) {
      const failure = failedFunction(descriptor, group.rawFunctionsById.get(descriptor.functionEntityId), stage, error);
      failures.push(failure);
      if (program === undefined) missing.push(missingFunction(descriptor, failure.reasons));
      else excluded.push({ program, execution: "failed", reasons: failure.reasons });
    }
  }
  const moduleContext = selectContext(fullContext, index, programs, group.moduleName);
  const navigation = selectNavigationContext(index, group);
  let printed;
  try {
    printed = printJavaScriptApplication(units, moduleContext, { moduleNames: [group.moduleName] });
  } catch (error) {
    const reason = `application: ${error instanceof Error ? error.message : String(error)}`;
    for (const unit of units) {
      const fn = unit.program.functions[0];
      failures.push({ functionId: fn?.functionId ?? unit.program.sirId,
        rawFunctionEntityKey: fn?.rawFunctionEntityKey ?? null, displayName: fn?.name ?? "<unknown>",
        emittedName: null, status: "failed", reasons: [reason], representedOperationIds: [] });
      excluded.push({ program: unit.program, execution: "failed", reasons: [reason] });
    }
    units.length = 0;
    printed = { schemaVersion: 1, kind: "javascript-application-source", canonicalization: "canonical-json-v1",
      sourceId: null, language: "javascript", languageVersion: "es2022", artifactId: fullContext.artifactId,
      recoveryContextId: fullContext.contextId, sourceSirIds: [], status: "none",
      text: "", syntax: { status: "valid", diagnostics: [] }, functions: [],
      coverage: { functions: 0, emittedFunctions: 0, unsupportedFunctions: 0,
        operations: 0, representedOperations: 0 } };
  }
  const printerFunctions = printed.functions.map((item) => item.status === "emitted" ? item :
    { ...item, emittedName: placeholderName(entityIdForKey(index, item.rawFunctionEntityKey)) });
  const allFunctions = [...printerFunctions, ...failures.map((item) => ({ ...item,
    emittedName: placeholderName(entityIdForKey(index, item.rawFunctionEntityKey)) }))];
  const placeholders = allFunctions.filter((item) => item.status !== "emitted").map(renderPlaceholder).join("\n");
  const header = `// ArkReverse 全量反编译输出\n// 原始模块：${safeComment(group.moduleName)}\n`;
  const sourceText = `${header}${printed.text}${printed.text.length > 0 && placeholders.length > 0 ? "\n" : ""}${placeholders}`;
  const sourceBytes = Buffer.from(sourceText);
  const sourceId = hashBytes(sourceBytes);
  const sourceOutputPath = resolveContained(outputDirectory, group.sourcePath);
  const reportRelativePath = `reports/${group.classEntityId}.json`;
  const resultRelativePath = `results/${group.classEntityId}.json`;
  const reportOutputPath = resolveContained(outputDirectory, reportRelativePath);
  const resultOutputPath = resolveContained(outputDirectory, resultRelativePath);
  const emittedFunctions = allFunctions.filter((item) => item.status === "emitted").length;
  const failedFunctions = allFunctions.filter((item) => item.status === "failed").length;
  const unsupportedFunctions = allFunctions.length - emittedFunctions - failedFunctions;
  const coverage = { functions: allFunctions.length, emittedFunctions, unsupportedFunctions, failedFunctions,
    operations: group.functions.reduce((count, item) => count + item.operations, 0),
    representedOperations: allFunctions.reduce((count, item) => count + item.representedOperationIds.length, 0) };
  const status = emittedFunctions === allFunctions.length ? "complete" : emittedFunctions === 0 ? "none" : "partial";
  const resultShard = buildProductionFunctionResultShard(units, printed, { artifactId: fullContext.artifactId,
    analysisRunKey: runKey,
    backendBuildId: buildId, classEntityId: group.classEntityId, sourceId, sourcePath: group.sourcePath,
    sourceText, spanOffset: header.length, excluded, missing });
  if (resultShard.results.length !== allFunctions.length)
    throw new Error(`Result shard ${group.classEntityId} covers ${resultShard.results.length}/${allFunctions.length} functions.`);
  const report = { schemaVersion: 1, kind: "javascript-module-source-report", moduleName: group.moduleName,
    classEntityId: group.classEntityId, sourcePath: group.sourcePath, sourceId, printerSourceId: printed.sourceId,
    artifactId: fullContext.artifactId, recoveryContextId: fullContext.contextId, status,
    syntax: printed.syntax, coverage, functions: allFunctions.map(withoutSpans), navigation,
    resultShard: { path: resultRelativePath, shardId: resultShard.shardId,
      originIndexId: resultShard.origins.indexId } };
  const resultBytes = Buffer.from(`${JSON.stringify(resultShard)}\n`);
  await Promise.all([
    writeAtomic(sourceOutputPath, sourceBytes),
    writeAtomic(reportOutputPath, Buffer.from(`${JSON.stringify(report, null, 2)}\n`)),
    writeAtomic(resultOutputPath, resultBytes),
  ]);
  return { classEntityId: group.classEntityId, moduleName: group.moduleName, module: group.module,
    sourcePath: group.sourcePath, reportPath: reportRelativePath, resultPath: resultRelativePath,
    sourceId, printerSourceId: printed.sourceId, resultShardId: resultShard.shardId,
    functionKeys: resultShard.results.map((item) => item.functionKey),
    byteSize: sourceBytes.length.toString(), sha256: sourceId, resultByteSize: resultBytes.length.toString(),
    resultSha256: hashBytes(resultBytes), status, syntaxStatus: printed.syntax.status, coverage,
    mappingCoverage: { resultFunctions: resultShard.results.length,
      generatedRanges: resultShard.origins.generatedRanges.length,
      originSets: resultShard.origins.originSets.length } };
}

function withoutSpans({ functionSpan: _functionSpan, operationSpans: _operationSpans, ...record }) { return record; }

function selectContext(context, index, programs, moduleName) {
  const functionKeys = new Set(programs.flatMap((program) => program.functions
    .flatMap((fn) => fn.rawFunctionEntityKey === null ? [] : [fn.rawFunctionEntityKey])));
  const literalKeys = new Set(programs.flatMap((program) => program.functions.flatMap((fn) => fn.operations)
    .flatMap((operation) => operation.payload.values)
    .flatMap((value) => value.kind === "literal-array" ? [value.rawEntityKey] : [])));
  return { ...context,
    functions: [...functionKeys].flatMap((key) => index.functionsByKey.get(key) ?? []),
    literalArrays: [...literalKeys].flatMap((key) => index.literalsByKey.get(key) ?? []),
    classBuffers: [...literalKeys].flatMap((key) => index.classBuffersByKey.get(key) ?? []),
    // Export resolution may cross several modules; the printer limits emitted import cells to moduleName.
    modules: context.modules,
    selectedModuleName: moduleName,
  };
}

function indexContext(context) {
  const classBuffersByMethodKey = new Map();
  for (const buffer of context.classBuffers) {
    for (const method of buffer.methods) {
      const values = classBuffersByMethodKey.get(method.rawFunctionEntityKey) ?? [];
      values.push(buffer); classBuffersByMethodKey.set(method.rawFunctionEntityKey, values);
    }
  }
  return { functionsByKey: new Map(context.functions.map((item) => [item.rawEntityKey, item])),
    entityIdByFunctionKey: new Map(context.functions.map((item) => [item.rawEntityKey, item.entityId])),
    literalsByKey: new Map(context.literalArrays.map((item) => [item.rawEntityKey, item])),
    classBuffersByKey: new Map(context.classBuffers.map((item) => [item.rawEntityKey, item])),
    classBuffersByMethodKey, modulesByName: new Map(context.modules.map((item) => [item.moduleName, item])) };
}

function selectNavigationContext(index, group) {
  const keys = new Set(group.functions.map((item) => item.functionEntityKey));
  const buffers = new Map();
  for (const key of keys) {
    for (const buffer of index.classBuffersByMethodKey.get(key) ?? []) buffers.set(buffer.rawEntityKey, buffer);
  }
  const module = index.modulesByName.get(group.moduleName);
  return { functions: [...keys].flatMap((key) => index.functionsByKey.has(key) ?
      [navigationFunction(index.functionsByKey.get(key))] : []),
    classBuffers: [...buffers.values()].map(navigationClassBuffer), modules: module === undefined ? [] : [module] };
}

function navigationFunction(item) {
  return { rawEntityKey: item.rawEntityKey, entityId: item.entityId, functionId: item.functionId,
    moduleName: item.moduleName, name: item.name, role: item.role, parameterCount: item.parameterCount,
    definitionSites: item.definitionSites };
}
function navigationClassBuffer(item) {
  return { rawEntityKey: item.rawEntityKey, status: item.status, methods: item.methods };
}

function buildGroups(raw, sir) {
  const classesById = new Map(raw.classes.map((item) => [item.entityId, item]));
  const rawFunctionsById = new Map(raw.functions.map((item) => [item.entityId, item]));
  const groupsByClass = new Map();
  for (const descriptor of sir.functions) {
    const rawFunction = rawFunctionsById.get(descriptor.functionEntityId);
    if (rawFunction === undefined || rawFunction.entityKey !== descriptor.functionEntityKey)
      throw new Error(`SIR function ${descriptor.functionEntityId} is absent from the raw manifest.`);
    const klass = classesById.get(rawFunction.classEntityId);
    if (klass === undefined) throw new Error(`Raw function ${rawFunction.entityId} has no class.`);
    const group = groupsByClass.get(klass.entityId) ?? { classEntityId: klass.entityId,
      moduleName: klass.name, module: klass.module === true, functions: [], rawFunctionsById };
    group.functions.push(descriptor); groupsByClass.set(klass.entityId, group);
  }
  const usedPaths = new Map();
  const groups = [...groupsByClass.values()].sort((left, right) => compareText(left.moduleName, right.moduleName));
  for (const group of groups) {
    const base = `source/${modulePath(group.moduleName)}`;
    const candidate = ensureJavaScriptExtension(base); const owner = usedPaths.get(candidate);
    group.sourcePath = owner === undefined ? candidate : appendSuffix(candidate, group.classEntityId);
    usedPaths.set(group.sourcePath, group.classEntityId);
  }
  return groups;
}

function failedFunction(descriptor, rawFunction, stage, error) {
  return { functionId: descriptor.functionEntityKey, rawFunctionEntityKey: descriptor.functionEntityKey,
    displayName: rawFunction?.name ?? "<unknown>", emittedName: null, status: "failed",
    reasons: [`${stage}: ${error instanceof Error ? error.message : String(error)}`], representedOperationIds: [] };
}

function missingFunction(descriptor, reasons) {
  return { functionKey: descriptor.functionEntityKey, analysisId: descriptor.sirId,
    execution: "failed", decode: descriptor.importStatus === "complete" ? "complete" : "partial",
    semantics: descriptor.semantics === "complete" ? "complete" : "partial", operations: descriptor.operations,
    loweredOperations: descriptor.loweredOperations, opaqueOperations: descriptor.opaqueOperations, reasons };
}

function unsupportedFunction(descriptor, rawFunction) {
  const reasons = [];
  if (descriptor.importStatus !== "complete") reasons.push("The backend function graph is partial.");
  if (descriptor.semantics !== "complete") reasons.push("At least one operation lacks reviewed semantics.");
  return { functionId: descriptor.functionEntityKey, rawFunctionEntityKey: descriptor.functionEntityKey,
    displayName: rawFunction?.name ?? "<unknown>", emittedName: null, status: "unsupported",
    reasons, representedOperationIds: [] };
}

function renderPlaceholder(fn) {
  const reason = fn.reasons.join("; ") || "当前版本尚未支持";
  return `/**\n * 尚未还原：${safeComment(fn.displayName)}\n * 原因：${safeComment(reason)}\n */\nfunction ${fn.emittedName}(...__ark_args) {\n    throw new Error(${JSON.stringify(`ArkReverse 尚未还原函数：${fn.displayName}`)});\n}\n`;
}

function placeholderName(entityId) {
  return `__ark_unrecovered_${String(entityId ?? "unknown").replace(/[^A-Za-z0-9_$]/g, "_")}`;
}

function entityIdForKey(index, key) { return key === null ? "unknown" : index.entityIdByFunctionKey.get(key) ?? "unknown"; }
function safeComment(value) { return String(value).replaceAll("*/", "* /").replace(/[\r\n]+/g, " "); }
function modulePath(moduleName) {
  let value = moduleName.replace(/^L&?/, "").replace(/;$/, "");
  const version = value.lastIndexOf("&"); if (version >= 0) value = value.slice(0, version);
  const parts = value.replaceAll("\\", "/").split("/").filter((part) => part && part !== "." && part !== "..")
    .map((part) => part.replace(/[^A-Za-z0-9._@+$-]/g, "_"));
  return parts.length === 0 ? "_unassigned/module" : parts.join("/");
}
function ensureJavaScriptExtension(path) { return /\.js$/i.test(path) ? path : `${path}.js`; }
function appendSuffix(path, suffix) { return path.replace(/\.js$/i, `~${suffix}.js`); }

function validateInputs(sir, raw, context) {
  if (sir.kind !== "raw-sir-shard-set" || !Array.isArray(sir.functions))
    throw new Error(`Expected a raw-sir-shard-set manifest: ${sirManifestPath}`);
  if (raw.kind !== "raw-snapshot-shard-set" || !Array.isArray(raw.functions) || !Array.isArray(raw.classes))
    throw new Error(`Expected a raw-snapshot-shard-set manifest: ${rawManifestPath}`);
  const errors = validateRecoveryContextV1(context);
  if (errors.length > 0) throw new Error(`Invalid recovery context: ${errors.join("; ")}`);
  if (sir.rawSnapshotId !== raw.snapshotId || sir.artifact?.artifactId !== raw.artifact?.artifactId ||
      context.artifactId !== raw.artifact?.artifactId || sir.functions.length !== raw.functions.length)
    throw new Error("SIR, raw, and recovery-context inputs describe different artifacts.");
}

async function prepareOutput(path, resume) {
  try {
    const info = await lstat(path);
    if (!info.isDirectory()) throw new Error(`Project output is not a directory: ${path}`);
    if (!resume && (await readdir(path)).length > 0) throw new Error(`Project output is not empty: ${path}`);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    await mkdir(path, { recursive: true, mode: 0o700 });
  }
}

async function readProgress(path, expected, groups) {
  let text;
  try { text = await readFile(path, "utf8"); }
  catch (error) { if (error?.code === "ENOENT") return []; throw error; }
  const lines = text.split("\n"); if (lines.at(-1) === "") lines.pop();
  if (lines.length === 0) return [];
  const header = JSON.parse(lines[0]);
  if (header.kind !== expected.kind || header.schemaVersion !== expected.schemaVersion ||
      header.sirSnapshotId !== expected.sirSnapshotId || header.rawSnapshotId !== expected.rawSnapshotId ||
      header.recoveryContextId !== expected.recoveryContextId) throw new Error("Project progress belongs to different inputs.");
  const groupById = new Map(groups.map((item) => [item.classEntityId, item])); const result = [];
  for (let index = 1; index < lines.length; index++) {
    let descriptor;
    try { descriptor = JSON.parse(lines[index]); }
    catch (error) { if (index === lines.length - 1) break; throw error; }
    const group = groupById.get(descriptor.classEntityId);
    if (group === undefined || descriptor.moduleName !== group.moduleName || descriptor.sourcePath !== group.sourcePath)
      throw new Error(`Project progress group ${descriptor.classEntityId} differs from the inputs.`);
    result.push(descriptor);
  }
  if (new Set(result.map((item) => item.classEntityId)).size !== result.length)
    throw new Error("Project progress contains duplicate source groups.");
  return result;
}

async function readCompletedManifest(output, sir, raw, context, expectedFiles) {
  let manifest;
  try { manifest = await readJson(resolve(output, "manifest.json")); }
  catch (error) { if (error?.code === "ENOENT") return null; throw error; }
  const { projectId: _projectId, ...unsigned } = manifest;
  if (manifest.kind !== "javascript-source-project" || manifest.projectId !== canonicalHash(unsigned) ||
      manifest.sirSnapshotId !== sir.snapshotId || manifest.rawSnapshotId !== raw.snapshotId ||
      manifest.recoveryContextId !== context.contextId || manifest.files?.length !== expectedFiles)
    throw new Error("Completed source-project manifest cannot be resumed because its input identity differs.");
  return manifest;
}

function reportProgress(files, totalFiles, functions, totalFunctions, initial) {
  if (initial || files === totalFiles || files % 25 === 0)
    process.stderr.write(`source: ${files}/${totalFiles} files, ${functions}/${totalFunctions} functions\n`);
}
function printResult(manifest, output) {
  process.stdout.write(`${JSON.stringify({ output: relative(process.cwd(), output), projectId: manifest.projectId,
    status: manifest.status, files: manifest.files.length, coverage: manifest.coverage }, null, 2)}\n`);
}
async function readJson(path) { return JSON.parse(await readFile(path, "utf8")); }
async function writeAtomic(path, bytes) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}`; await writeFile(temporary, bytes, { flag: "w", mode: 0o600 });
  await rename(temporary, path);
}
function resolveContained(root, child) {
  const result = resolve(root, child); const rel = relative(root, result);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`)) throw new Error(`Path escapes root: ${child}`);
  return result;
}
function hashBytes(bytes) { return `sha256:${createHash("sha256").update(bytes).digest("hex")}`; }
function compareText(left, right) { return left < right ? -1 : left > right ? 1 : 0; }

function parseArguments(args) {
  let sirManifestArgument; let rawManifestArgument; let contextArgument; let outputArgument;
  let resume = false; let concurrency = 2; let classEntityId;
  for (let index = 0; index < args.length; index++) {
    const value = args[index];
    if (value === "--raw-manifest") rawManifestArgument = args[++index];
    else if (value === "--context") contextArgument = args[++index];
    else if (value === "--output") outputArgument = args[++index];
    else if (value === "--class") classEntityId = args[++index];
    else if (value === "--resume") resume = true;
    else if (value === "--concurrency") {
      concurrency = Number(args[++index]);
      if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 8)
        throw new Error("--concurrency must be an integer from 1 to 8.");
    } else if (value?.startsWith("-")) throw new Error(`Unknown option ${value}.`);
    else if (sirManifestArgument === undefined) sirManifestArgument = value;
    else throw new Error(`Unexpected argument ${value}.`);
  }
  if (sirManifestArgument === undefined || rawManifestArgument === undefined ||
      contextArgument === undefined || outputArgument === undefined) {
    throw new Error("usage: render-javascript-project.mjs <sir-manifest.json> --raw-manifest <raw-manifest.json> --context <context.json> --output <directory> [--class <entity-id>] [--resume] [--concurrency <1-8>]");
  }
  if (classEntityId !== undefined && !/^[0-9]+$/.test(classEntityId))
    throw new Error("--class must be a decimal class entity ID.");
  return { sirManifestArgument, rawManifestArgument, contextArgument, outputArgument, classEntityId,
    resume, concurrency };
}
