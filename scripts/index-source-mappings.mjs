#!/usr/bin/env node
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { encodeSourceMappingPack, IndexService, SOURCE_MAPPING_PACK_CODEC } from "../packages/indexer/dist/src/index.js";
import { validateFunctionResult } from "../packages/result/dist/src/index.js";
import { canonicalHash } from "../packages/sir/dist/src/index.js";

const [manifestArgument, rawManifestArgument, databaseArgument] = process.argv.slice(2);
if (manifestArgument === undefined || rawManifestArgument === undefined || process.argv.length > 5) {
  process.stderr.write("Usage: node scripts/index-source-mappings.mjs <source-project-manifest.json> <raw-manifest.json> [index.sqlite]\n");
  process.exit(2);
}
const manifestPath = resolve(manifestArgument); const root = dirname(manifestPath);
const databasePath = resolve(databaseArgument ?? resolve(root, "index.sqlite"));
const databaseRoot = dirname(databasePath);
const [manifest, raw] = await Promise.all([readJson(manifestPath), readJson(resolve(rawManifestArgument))]);
validateManifest(manifest, raw);
const index = await IndexService.open(databasePath, { projectId: `source-project:${manifest.projectId}` });
const startedAt = performance.now();
try {
  index.upsertArtifact({ artifactId: manifest.artifactId, objectHash: manifest.artifactId,
    byteSize: Number(raw.artifact.size), mediaKind: "application/vnd.ark.abc" });
  index.resetAnalysisRun({ runKey: manifest.analysis.runKey, artifactId: manifest.artifactId,
    backendBuildId: manifest.analysis.backendBuildId, configObject: manifest.projectId, status: "indexing" });
  let indexedFunctions = 0;
  let compressedBytes = 0;
  for (let position = 0; position < manifest.files.length; position++) {
    const descriptor = manifest.files[position];
    const [sourceBytes, resultBytes, reportBytes] = await Promise.all([
      readRegularFile(resolveContained(root, descriptor.sourcePath)),
      readRegularFile(resolveContained(root, descriptor.resultPath)),
      readRegularFile(resolveContained(root, descriptor.reportPath)),
    ]);
    if (sourceBytes.length.toString() !== descriptor.byteSize || hashBytes(sourceBytes) !== descriptor.sha256 ||
        resultBytes.length.toString() !== descriptor.resultByteSize || hashBytes(resultBytes) !== descriptor.resultSha256)
      throw new Error(`Source or result content differs for ${descriptor.sourcePath}.`);
    const shard = JSON.parse(resultBytes.toString("utf8")); validateShard(shard, descriptor, manifest);
    const report = JSON.parse(reportBytes.toString("utf8")); validateReport(report, descriptor, manifest);
    index.upsertPrintedSources([{ printedKey: descriptor.sourceId, runKey: manifest.analysis.runKey,
      sourcePath: descriptor.sourcePath, byteSize: sourceBytes.length, sha256: descriptor.sha256 }]);
    index.upsertFunctionResults(shard.results.map((result) => ({ runKey: manifest.analysis.runKey,
      functionKey: result.functionKey, resultObject: result.resultId, execution: result.execution,
      decode: result.decode, semantics: result.semantics, structure: result.structure, sourceKind: result.sourceKind })));
    for (const result of shard.results) for (let diagnosticIndex = 0;
      diagnosticIndex < result.diagnostics.length; diagnosticIndex++) {
      const diagnostic = result.diagnostics[diagnosticIndex];
      index.addDiagnostic({ diagnosticId: analysisDiagnosticId(manifest.analysis.runKey, result.functionKey,
        diagnostic, diagnosticIndex), runKey: manifest.analysis.runKey, artifactId: manifest.artifactId,
        functionKey: result.functionKey, stage: diagnostic.stage, severity: diagnostic.severity,
        code: diagnostic.code, detail: diagnostic });
    }
    const encoded = encodeSourceMappingPack({
      origins: shard.origins.originSets.map((origin) => ({ originSetId: origin.originSetId,
        functionKey: origin.functionEntityKey, precision: origin.precision,
        instructionEntityKeys: origin.instructionEntityKeys, pcRanges: origin.pcRanges })),
      ranges: shard.origins.generatedRanges.map((range) => ({ functionKey: range.functionKey,
        generatedStart: range.sourceStart, generatedEnd: range.sourceEnd, astNodeId: range.sourceEntityId,
        originSetIds: range.originSetIds })),
    });
    const digest = encoded.sha256.slice("sha256:".length);
    const absolutePackPath = join(databaseRoot, "mapping-packs", digest.slice(0, 2), `${digest}.arkrmap.br`);
    await publishPack(absolutePackPath, encoded.bytes, encoded.sha256);
    const packPath = relative(databaseRoot, absolutePackPath);
    index.upsertSourceMappingPack({ runKey: manifest.analysis.runKey, printedKey: descriptor.sourceId, packPath,
      packSha256: encoded.sha256, codec: SOURCE_MAPPING_PACK_CODEC,
      compressedByteSize: encoded.bytes.length, uncompressedByteSize: encoded.uncompressedByteSize,
      originSetCount: encoded.originSetCount, generatedRangeCount: encoded.generatedRangeCount,
      rangeOriginRelationCount: encoded.rangeOriginRelationCount, functionKeys: descriptor.functionKeys });
    index.upsertReferences(classInheritanceReferences(report, manifest.rawSnapshotId));
    compressedBytes += encoded.bytes.length;
    indexedFunctions += shard.results.length;
    if ((position + 1) % 100 === 0 || position + 1 === manifest.files.length)
      process.stderr.write(`index source mappings: ${position + 1}/${manifest.files.length} files, ${indexedFunctions} functions, ${formatBytes(compressedBytes)} packs\n`);
  }
  index.completeAnalysisRun(manifest.analysis.runKey);
  process.stdout.write(`${JSON.stringify({ databasePath: relative(process.cwd(), databasePath),
    analysisRunKey: manifest.analysis.runKey, elapsedMs: Math.round(performance.now() - startedAt),
    counts: index.analysisCounts(manifest.analysis.runKey) }, null, 2)}\n`);
} finally { index.close(); }

function validateManifest(manifest, raw) {
  const { projectId: _projectId, ...unsigned } = manifest;
  if (manifest.schemaVersion !== 2 || manifest.kind !== "javascript-source-project" ||
      manifest.projectId !== canonicalHash(unsigned) || manifest.artifactId !== raw.artifact?.artifactId ||
      manifest.rawSnapshotId !== raw.snapshotId || !Array.isArray(manifest.files) ||
      typeof manifest.analysis?.runKey !== "string") throw new Error("Source project and raw manifest identities differ.");
}
function validateReport(report, descriptor, manifest) {
  if (report.kind !== "javascript-module-source-report" || report.artifactId !== manifest.artifactId ||
      report.sourceId !== descriptor.sourceId || report.classEntityId !== descriptor.classEntityId ||
      !Array.isArray(report.navigation?.functions)) throw new Error(`Invalid source report ${descriptor.reportPath}.`);
}
function classInheritanceReferences(report, revisionKey) {
  return report.navigation.functions.flatMap((fn) => fn.definitionSites.flatMap((site) => {
    const base = site.kind === "class-constructor" ? site.baseClass : undefined;
    if (base === undefined || base.kind === "none") return [];
    const targetKey = base.rawFunctionEntityKey ?? null;
    const targetText = targetKey === null ? base.kind === "null" ? "null" :
      base.name ?? "<unresolved-base-class>" : null;
    const identity = { kind: "class-inheritance-reference", version: 1, revisionKey,
      sourceKey: fn.rawEntityKey, siteId: site.operationId, relation: "extends" };
    return [{ referenceId: canonicalHash(identity), revisionKey, sourceKey: fn.rawEntityKey,
      siteId: site.operationId, targetKey, targetText, relation: "extends", certainty: base.certainty,
      pc: operationPc(site.operationId), evidence: { source: "recovery-context", baseKind: base.kind,
        valueId: base.valueId, definitionOperationId: base.operationId } }];
  }));
}
function operationPc(operationId) {
  const match = /@pc:([^:@]+)(?::|$)/.exec(operationId);
  return match?.[1] ?? null;
}
function validateShard(shard, descriptor, manifest) {
  const { shardId: _shardId, ...unsigned } = shard;
  const { indexId: _indexId, ...originUnsigned } = shard.origins ?? {};
  if (shard.kind !== "production-function-result-shard" || shard.shardId !== canonicalHash(unsigned) ||
      shard.shardId !== descriptor.resultShardId || shard.analysisRunKey !== manifest.analysis.runKey ||
      shard.sourceId !== descriptor.sourceId || shard.sourcePath !== descriptor.sourcePath ||
      shard.origins?.indexId !== canonicalHash(originUnsigned)) throw new Error(`Invalid result shard ${descriptor.resultPath}.`);
  const originIds = new Set(shard.origins.originSets.map((item) => item.originSetId));
  for (const range of shard.origins.generatedRanges) {
    if (range.sourceStart < 0 || range.sourceEnd < range.sourceStart ||
        range.originSetIds.some((id) => !originIds.has(id))) throw new Error(`Invalid range in ${descriptor.resultPath}.`);
  }
  for (const result of shard.results) {
    const errors = validateFunctionResult(result);
    if (errors.length > 0) throw new Error(`${descriptor.resultPath}/${result.functionKey}: ${errors.join("; ")}`);
  }
  const resultKeys = new Set(shard.results.map((result) => result.functionKey));
  if (!Array.isArray(descriptor.functionKeys) || descriptor.functionKeys.length !== resultKeys.size ||
      descriptor.functionKeys.some((key) => !resultKeys.has(key)))
    throw new Error(`Function catalog differs for ${descriptor.resultPath}.`);
}
async function readRegularFile(path) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(`Not a regular file: ${path}`);
  return readFile(path);
}
async function publishPack(path, bytes, expectedHash) {
  try {
    const existing = await readRegularFile(path);
    if (hashBytes(existing) === expectedHash) return;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}`;
  await writeFile(temporary, bytes, { mode: 0o600 });
  await rename(temporary, path);
}
async function readJson(path) { return JSON.parse(await readFile(path, "utf8")); }
function resolveContained(base, child) {
  const target = resolve(base, child); const rel = relative(base, target);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`)) throw new Error(`Path escapes root: ${child}`);
  return target;
}
function hashBytes(bytes) { return `sha256:${createHash("sha256").update(bytes).digest("hex")}`; }
function analysisDiagnosticId(runKey, functionKey, diagnostic, index) {
  const digest = createHash("sha256").update("analysis-diagnostic-v1").update("\0").update(runKey).update("\0")
    .update(functionKey).update("\0").update(String(index)).update("\0").update(JSON.stringify(diagnostic)).digest("hex");
  return `sha256:${digest}`;
}
function formatBytes(value) { return `${(value / 1024 / 1024).toFixed(1)} MiB`; }
