#!/usr/bin/env node
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { RawFunctionShardReader } from "../packages/abckit/dist/src/index.js";
import { analyzeSir, buildSirAst, scheduleSir, structureSir } from "../packages/sir/dist/src/index.js";
import { printJavaScriptApplication } from "../packages/printer/dist/src/index.js";
import { validateRecoveryContextV1 } from "../packages/recover/dist/src/index.js";

const { manifestArgument, contextArgument, outputArgument, reportArgument } = parseArguments(process.argv.slice(2));
const manifestPath = resolve(manifestArgument); const contextPath = resolve(contextArgument);
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
const context = JSON.parse(await readFile(contextPath, "utf8"));
if (manifest.kind !== "raw-sir-shard-set" || !Array.isArray(manifest.functions))
  throw new Error(`Expected a raw-sir-shard-set manifest: ${manifestPath}`);
const contextErrors = validateRecoveryContextV1(context);
if (contextErrors.length > 0) throw new Error(`Invalid recovery context: ${contextErrors.join("; ")}`);
if (manifest.artifact?.artifactId !== context.artifactId)
  throw new Error("SIR manifest and recovery context describe different artifacts.");
const root = resolve(dirname(manifestPath), manifest.storage?.root ?? "."); const units = [];
const reader = new RawFunctionShardReader(root);
try {
  for (const descriptor of manifest.functions) {
    const program = JSON.parse((await reader.read(descriptor)).toString("utf8"));
    const analysis = analyzeSir(program); const schedule = scheduleSir(program, analysis);
    const structure = structureSir(program, analysis, schedule);
    units.push({ program, ast: buildSirAst(program, analysis, schedule, structure) });
  }
} finally {
  await reader.close();
}
const source = printJavaScriptApplication(units, context);
const outputPath = resolve(outputArgument); await mkdir(dirname(outputPath), { recursive: true });
await writeFile(outputPath, source.text, "utf8");
const report = { schemaVersion: 1, kind: "javascript-application-render-report", sourceId: source.sourceId,
  artifactId: source.artifactId, recoveryContextId: source.recoveryContextId, status: source.status,
  syntax: source.syntax, coverage: source.coverage, functions: source.functions };
if (reportArgument !== undefined) {
  const reportPath = resolve(reportArgument); await mkdir(dirname(reportPath), { recursive: true });
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}
const reasonCounts = new Map();
for (const fn of source.functions.filter((item) => item.status === "unsupported")) {
  for (const reason of fn.reasons) reasonCounts.set(reason, (reasonCounts.get(reason) ?? 0) + 1);
}
process.stdout.write(`${JSON.stringify({ output: relative(process.cwd(), outputPath),
  report: reportArgument === undefined ? null : relative(process.cwd(), resolve(reportArgument)),
  sourceId: source.sourceId, syntax: source.syntax.status, coverage: source.coverage,
  topReasons: [...reasonCounts].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0])).slice(0, 12)
    .map(([reason, functions]) => ({ reason, functions })) }, null, 2)}\n`);

function parseArguments(args) {
  let manifestArgument; let contextArgument; let outputArgument; let reportArgument;
  for (let index = 0; index < args.length; index++) {
    const value = args[index];
    if (value === "--context") contextArgument = args[++index];
    else if (value === "--output") outputArgument = args[++index];
    else if (value === "--report") reportArgument = args[++index];
    else if (value?.startsWith("-")) throw new Error(`Unknown option ${value}.`);
    else if (manifestArgument === undefined) manifestArgument = value;
    else throw new Error(`Unexpected argument ${value}.`);
  }
  if (manifestArgument === undefined || contextArgument === undefined || outputArgument === undefined)
    throw new Error("usage: render-javascript-application.mjs <sir-manifest.json> --context <context.json> --output <application.js> [--report <report.json>]");
  return { manifestArgument, contextArgument, outputArgument, reportArgument };
}
