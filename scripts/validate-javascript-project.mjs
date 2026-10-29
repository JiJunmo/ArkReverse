#!/usr/bin/env node
import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { validateFunctionResult } from "../packages/result/dist/src/index.js";
import { canonicalHash } from "../packages/sir/dist/src/index.js";

const [manifestArgument] = process.argv.slice(2);
if (manifestArgument === undefined || process.argv.length !== 3) {
  throw new Error("usage: validate-javascript-project.mjs <source-project-manifest.json>");
}
const manifestPath = resolve(manifestArgument);
const root = await realpath(resolve(dirname(manifestPath)));
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
const errors = [];
const { projectId: _projectId, ...unsigned } = manifest;
if (![1, 2].includes(manifest.schemaVersion) || manifest.kind !== "javascript-source-project" ||
    manifest.canonicalization !== "canonical-json-v1") errors.push("Source-project manifest envelope is invalid.");
if (manifest.projectId !== canonicalHash(unsigned)) errors.push("Source-project ID differs from canonical content.");
if (!Array.isArray(manifest.files)) errors.push("Source-project file inventory is absent.");
if (errors.length > 0) throw new Error(errors.join("\n"));
if (new Set(manifest.files.map((item) => item.classEntityId)).size !== manifest.files.length)
  errors.push("Source-project class IDs are not unique.");
if (new Set(manifest.files.map((item) => item.sourcePath)).size !== manifest.files.length)
  errors.push("Source-project paths are not unique.");
if (new Set(manifest.files.map((item) => item.reportPath)).size !== manifest.files.length)
  errors.push("Source-project report paths are not unique.");
if (manifest.schemaVersion === 2 && new Set(manifest.files.map((item) => item.resultPath)).size !== manifest.files.length)
  errors.push("Source-project result paths are not unique.");

const functionKeys = new Set();
const coverage = { functions: 0, emittedFunctions: 0, unsupportedFunctions: 0, failedFunctions: 0,
  operations: 0, representedOperations: 0 };
const mappingCoverage = { resultFunctions: 0, generatedRanges: 0, originSets: 0 };
const concurrency = 8;
for (let start = 0; start < manifest.files.length; start += concurrency) {
  const batch = await Promise.all(manifest.files.slice(start, start + concurrency).map(validateFile));
  for (const result of batch) {
    errors.push(...result.errors);
    for (const key of result.functionKeys) {
      if (functionKeys.has(key)) errors.push(`Duplicate function key ${key}.`);
      functionKeys.add(key);
    }
    for (const key of Object.keys(coverage)) coverage[key] += result.coverage[key];
    for (const key of Object.keys(mappingCoverage)) mappingCoverage[key] += result.mappingCoverage[key];
  }
  const completed = Math.min(start + concurrency, manifest.files.length);
  if (completed === manifest.files.length || completed % 500 === 0)
    process.stderr.write(`verify source: ${completed}/${manifest.files.length}\n`);
}
if (manifest.schemaVersion === 2) for (const key of Object.keys(mappingCoverage)) {
  if (mappingCoverage[key] !== manifest.mappingCoverage?.[key])
    errors.push(`Source-project ${key} mapping coverage differs: ${mappingCoverage[key]} != ${manifest.mappingCoverage?.[key]}.`);
}
for (const key of Object.keys(coverage)) {
  if (coverage[key] !== manifest.coverage?.[key])
    errors.push(`Source-project ${key} coverage differs: ${coverage[key]} != ${manifest.coverage?.[key]}.`);
}
if (errors.length > 0) throw new Error(errors.slice(0, 100).join("\n"));
process.stdout.write(`${JSON.stringify({ manifest: relative(process.cwd(), manifestPath),
  projectId: manifest.projectId, files: manifest.files.length, uniqueFunctions: functionKeys.size,
  syntax: "valid", coverage, ...(manifest.schemaVersion === 2 ? { mappingCoverage } : {}) }, null, 2)}\n`);

async function validateFile(descriptor) {
  const localErrors = []; const sourcePath = resolveContained(root, descriptor.sourcePath);
  const reportPath = resolveContained(root, descriptor.reportPath);
  const [sourceBytes, report] = await Promise.all([readRegularFile(sourcePath),
    readRegularFile(reportPath).then((bytes) => JSON.parse(bytes.toString("utf8")))]);
  if (sourceBytes.length.toString() !== descriptor.byteSize || hashBytes(sourceBytes) !== descriptor.sha256)
    localErrors.push(`Source file ${descriptor.sourcePath} differs from its manifest.`);
  const sourceFile = ts.createSourceFile(descriptor.sourcePath, sourceBytes.toString("utf8"),
    ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
  const diagnostics = sourceFile.parseDiagnostics ?? [];
  if (diagnostics.length > 0) localErrors.push(`Source file ${descriptor.sourcePath} has ${diagnostics.length} parse errors.`);
  if (report.kind !== "javascript-module-source-report" || report.classEntityId !== descriptor.classEntityId ||
      report.moduleName !== descriptor.moduleName || report.sourcePath !== descriptor.sourcePath ||
      !Array.isArray(report.functions)) localErrors.push(`Report ${descriptor.reportPath} identity differs.`);
  const fileCoverage = { functions: report.functions.length,
    emittedFunctions: report.functions.filter((item) => item.status === "emitted").length,
    unsupportedFunctions: report.functions.filter((item) => item.status === "unsupported").length,
    failedFunctions: report.functions.filter((item) => item.status === "failed").length,
    operations: report.coverage?.operations ?? 0,
    representedOperations: report.functions.reduce((count, item) => count +
      (Array.isArray(item.representedOperationIds) ? item.representedOperationIds.length : 0), 0) };
  for (const key of Object.keys(fileCoverage)) {
    if (fileCoverage[key] !== descriptor.coverage?.[key] || fileCoverage[key] !== report.coverage?.[key])
      localErrors.push(`Report ${descriptor.reportPath} ${key} coverage differs.`);
  }
  let fileMappingCoverage = { resultFunctions: 0, generatedRanges: 0, originSets: 0 };
  if (manifest.schemaVersion === 2) {
    const resultBytes = await readRegularFile(resolveContained(root, descriptor.resultPath));
    if (resultBytes.length.toString() !== descriptor.resultByteSize || hashBytes(resultBytes) !== descriptor.resultSha256)
      localErrors.push(`Result file ${descriptor.resultPath} differs from its manifest.`);
    const shard = JSON.parse(resultBytes.toString("utf8"));
    const { shardId: _shardId, ...shardUnsigned } = shard;
    const { indexId: _indexId, ...originUnsigned } = shard.origins ?? {};
    if (shard.kind !== "production-function-result-shard" || shard.shardId !== canonicalHash(shardUnsigned) ||
        shard.shardId !== descriptor.resultShardId || shard.analysisRunKey !== manifest.analysis?.runKey ||
        shard.sourceId !== descriptor.sourceId || shard.sourcePath !== descriptor.sourcePath ||
        shard.origins?.indexId !== canonicalHash(originUnsigned)) localErrors.push(`Result ${descriptor.resultPath} identity differs.`);
    const origins = new Set((shard.origins?.originSets ?? []).map((item) => item.originSetId));
    const sourceLength = sourceBytes.toString("utf8").length;
    for (const range of shard.origins?.generatedRanges ?? []) {
      if (!Number.isSafeInteger(range.sourceStart) || !Number.isSafeInteger(range.sourceEnd) ||
          range.sourceStart < 0 || range.sourceEnd <= range.sourceStart || range.sourceEnd > sourceLength ||
          range.originSetIds.some((id) => !origins.has(id))) localErrors.push(`Result ${descriptor.resultPath} has an invalid range.`);
    }
    for (const result of shard.results ?? []) for (const error of validateFunctionResult(result))
      localErrors.push(`Result ${descriptor.resultPath}/${result.functionKey}: ${error}.`);
    const reportKeys = new Set(report.functions.map((item) => item.rawFunctionEntityKey ?? item.functionId));
    const resultKeys = new Set((shard.results ?? []).map((item) => item.functionKey));
    if (reportKeys.size !== resultKeys.size || [...reportKeys].some((key) => !resultKeys.has(key)))
      localErrors.push(`Result ${descriptor.resultPath} function inventory differs from its report.`);
    if (!Array.isArray(descriptor.functionKeys) || descriptor.functionKeys.length !== resultKeys.size ||
        descriptor.functionKeys.some((key) => !resultKeys.has(key)))
      localErrors.push(`Manifest function inventory differs for ${descriptor.resultPath}.`);
    fileMappingCoverage = { resultFunctions: shard.results?.length ?? 0,
      generatedRanges: shard.origins?.generatedRanges?.length ?? 0,
      originSets: shard.origins?.originSets?.length ?? 0 };
    for (const key of Object.keys(fileMappingCoverage)) if (fileMappingCoverage[key] !== descriptor.mappingCoverage?.[key])
      localErrors.push(`Result ${descriptor.resultPath} ${key} coverage differs.`);
  }
  return { errors: localErrors, coverage: fileCoverage,
    mappingCoverage: fileMappingCoverage,
    functionKeys: report.functions.map((item) => item.rawFunctionEntityKey ?? item.functionId) };
}

async function readRegularFile(path) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(`Not a regular project file: ${path}`);
  return readFile(path);
}
function resolveContained(base, child) {
  const target = resolve(base, child); const rel = relative(base, target);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`)) throw new Error(`Project path escapes root: ${child}`);
  return target;
}
function hashBytes(bytes) { return `sha256:${createHash("sha256").update(bytes).digest("hex")}`; }
