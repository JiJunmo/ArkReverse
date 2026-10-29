#!/usr/bin/env node
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, relative, resolve } from "node:path";
import { IndexService } from "../packages/indexer/dist/src/index.js";
import { AnalysisCatalog } from "../packages/workbench/dist/src/catalog.js";

const [manifestArgument, outputArgument, databaseArgument] = process.argv.slice(2);
if (manifestArgument === undefined || process.argv.length > 5) {
  process.stderr.write("Usage: node scripts/validate-production-source-mapping.mjs <source-project-manifest.json> [evidence.json] [index.sqlite]\n");
  process.exit(2);
}
const manifestPath = resolve(manifestArgument); const root = dirname(manifestPath);
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
if (manifest.schemaVersion !== 2 || manifest.kind !== "javascript-source-project" ||
    typeof manifest.analysis?.runKey !== "string") throw new Error("Expected a production source-project manifest.");
const descriptor = manifest.files.find((item) => item.sourcePath.endsWith("/Ability/MainAbility.js"));
if (descriptor === undefined) throw new Error("MainAbility source descriptor is absent.");
const [report, shard, source] = await Promise.all([
  readJson(resolve(root, descriptor.reportPath)), readJson(resolve(root, descriptor.resultPath)),
  readFile(resolve(root, descriptor.sourcePath), "utf8"),
]);
const onCreate = report.functions.find((item) => item.displayName?.includes("onCreate"));
if (onCreate === undefined) throw new Error("MainAbility.onCreate is absent from its report.");
const origins = new Map(shard.origins.originSets.map((item) => [item.originSetId, item]));
let selected;
for (const range of shard.origins.generatedRanges) {
  if (range.functionKey !== onCreate.rawFunctionEntityKey || range.kind !== "operation") continue;
  const origin = range.originSetIds.map((id) => origins.get(id)).find((item) =>
    item?.precision === "instruction_exact" && item.pcRanges.length > 0);
  if (origin !== undefined) { selected = { range, origin }; break; }
}
if (selected === undefined) throw new Error("MainAbility.onCreate has no instruction-exact production range.");
const databasePath = resolve(databaseArgument ?? resolve(root, "index.sqlite"));
const index = await IndexService.open(databasePath, { projectId: `validation:${manifest.projectId}` });
let databaseEvidence;
try {
  const sourceToOriginal = index.generatedAt(manifest.analysis.runKey, descriptor.sourceId,
    selected.range.sourceStart);
  const pc = selected.origin.pcRanges[0].startPc;
  const originalToSource = index.generatedForPc(manifest.analysis.runKey, onCreate.rawFunctionEntityKey, pc);
  if (!sourceToOriginal.some((item) => item.originSetId === selected.origin.originSetId) ||
      !originalToSource.some((item) => item.originSetId === selected.origin.originSetId &&
        item.generatedStart === selected.range.sourceStart)) throw new Error("SQLite bidirectional mapping is inconsistent.");
  databaseEvidence = { counts: index.counts(), analysisCounts: index.analysisCounts(manifest.analysis.runKey),
    sourceToOriginal: sourceToOriginal[0], originalToSource: originalToSource[0] };
} finally { index.close(); }

const analysesRoot = dirname(dirname(root)); const projectId = basename(dirname(root));
const catalog = new AnalysisCatalog({ analysesRoot }); await catalog.refresh();
const fileId = `source-file:${descriptor.sourcePath.replace(/^source\//, "")}`;
const workbenchSource = await catalog.getSourceOrigins(projectId, "modules", fileId, selected.range.sourceStart);
const workbenchReverse = await catalog.getGeneratedRanges(projectId, "modules", onCreate.rawFunctionEntityKey,
  selected.origin.pcRanges[0].startPc);
if (!workbenchSource.some((item) => item.originSetId === selected.origin.originSetId) ||
    !workbenchReverse.some((item) => item.originSetId === selected.origin.originSetId))
  throw new Error("Workbench bidirectional mapping API is inconsistent.");

const point = sourcePoint(source, selected.range.sourceStart);
const evidence = { schemaVersion: 1, kind: "production-source-mapping-validation", status: "passed",
  projectId: manifest.projectId, analysisRunKey: manifest.analysis.runKey, databasePath,
  sourceProject: { files: manifest.files.length, coverage: manifest.coverage,
    mappingCoverage: manifest.mappingCoverage },
  sample: { moduleName: descriptor.moduleName, sourcePath: descriptor.sourcePath, sourceId: descriptor.sourceId,
    functionName: onCreate.displayName, functionKey: onCreate.rawFunctionEntityKey,
    generated: { start: selected.range.sourceStart, end: selected.range.sourceEnd, line: point.line,
      column: point.column, text: source.slice(selected.range.sourceStart, selected.range.sourceEnd) },
    origin: selected.origin }, database: databaseEvidence,
  workbench: { sourceToOriginalCount: workbenchSource.length, originalToSourceCount: workbenchReverse.length } };
if (outputArgument !== undefined) await writeAtomic(resolve(outputArgument), `${JSON.stringify(evidence, null, 2)}\n`);
process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);

function sourcePoint(text, offset) {
  const before = text.slice(0, offset); const lines = before.split("\n");
  return { line: lines.length, column: lines.at(-1)?.length ?? 0 };
}
async function readJson(path) { return JSON.parse(await readFile(path, "utf8")); }
async function writeAtomic(path, text) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}`; await writeFile(temporary, text, { mode: 0o600 });
  await rename(temporary, path);
}
