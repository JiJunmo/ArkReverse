#!/usr/bin/env node
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { RawFunctionShardReader } from "../packages/abckit/dist/src/index.js";
import { analyzeSir, buildSirAst, scheduleSir, structureSir } from "../packages/sir/dist/src/index.js";
import { printJavaScriptSource, printLowLevelSource } from "../packages/printer/dist/src/index.js";
import { validateRecoveryContextV1 } from "../packages/recover/dist/src/index.js";

const { manifestArgument, outputArgument, contextArgument } = parseArguments(process.argv.slice(2));
const manifestPath = resolve(manifestArgument);
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
if (manifest.kind !== "raw-sir-shard-set" || !Array.isArray(manifest.functions)) {
  throw new Error(`Expected a raw-sir-shard-set manifest: ${manifestPath}`);
}
const context = contextArgument === undefined ? undefined : JSON.parse(await readFile(resolve(contextArgument), "utf8"));
if (context !== undefined) {
  const errors = validateRecoveryContextV1(context);
  if (errors.length > 0) throw new Error(`Invalid recovery context: ${errors.join("; ")}`);
  if (context.artifactId !== manifest.artifact?.artifactId) throw new Error("Recovery context artifact does not match SIR manifest.");
}

const functionResults = [];
const sirRoot = resolve(dirname(manifestPath), manifest.storage?.root ?? ".");
const reader = new RawFunctionShardReader(sirRoot);
try { for (const entry of manifest.functions) {
  let stage = "read";
  try {
    const program = JSON.parse((await reader.read(entry)).toString("utf8"));
    if (program.functions.length !== 1) throw new Error(`Expected one function, got ${program.functions.length}.`);
    const fn = program.functions[0];
    stage = "analysis"; const analysis = analyzeSir(program);
    stage = "schedule"; const schedule = scheduleSir(program, analysis);
    stage = "structure"; const structure = structureSir(program, analysis, schedule);
    stage = "ast"; const ast = buildSirAst(program, analysis, schedule, structure);
    stage = "low-level"; const lowLevel = printLowLevelSource(program, ast);
    stage = "javascript"; const javascript = printJavaScriptSource(program, ast, context);
    const result = javascript.functions[0];
    functionResults.push({ entityId: entry.functionEntityId, functionId: fn.functionId, name: fn.name,
      operations: fn.operations.length, blocks: fn.blocks.length, javascriptStatus: result.status,
      lowLevelStatus: lowLevel.status, reasons: result.reasons, operationKinds: countBy(fn.operations, (item) => item.kind),
      structure: { regions: structure.coverage.sequences + structure.coverage.ifs + structure.coverage.switches +
          structure.coverage.loops + structure.coverage.degradedRegions,
        ifs: structure.coverage.ifs, switches: structure.coverage.switches, loops: structure.coverage.loops,
        degradedRegions: structure.coverage.degradedRegions,
        unclassifiedTransfers: structure.coverage.unclassifiedTransfers },
      ast: { criticalEdgeBlocks: ast.coverage.criticalEdgeBlocks,
        unresolvedPhiOperands: ast.coverage.unresolvedPhiOperands } });
  } catch (error) {
    functionResults.push({ entityId: entry.functionEntityId, functionId: null, name: null,
      operations: Number(entry.operations), blocks: Number(entry.blocks), javascriptStatus: "failed",
      lowLevelStatus: "failed", reasons: [], operationKinds: {}, structure: null, ast: null,
      failure: { stage, message: error instanceof Error ? error.message : String(error) } });
  }
} } finally { await reader.close(); }

const unsupported = functionResults.filter((item) => item.javascriptStatus === "unsupported");
const categoryFunctions = new Map();
const categoryReasons = new Map();
const unsupportedKinds = new Map();
for (const item of unsupported) {
  for (const reason of item.reasons) {
    const category = reasonCategory(reason);
    addSet(categoryFunctions, category, item.entityId);
    addSet(categoryReasons, category, normalizeReason(reason));
    if (reason.startsWith("Unsupported JavaScript operation kinds: ")) {
      for (const kind of reason.slice("Unsupported JavaScript operation kinds: ".length, -1).split(", ")) {
        const current = unsupportedKinds.get(kind) ?? { kind, functions: new Set(), operations: 0, examples: [] };
        current.functions.add(item.entityId);
        current.operations += item.operationKinds[kind] ?? 0;
        if (current.examples.length < 5) current.examples.push(item.entityId);
        unsupportedKinds.set(kind, current);
      }
    }
  }
}

const failures = functionResults.filter((item) => item.javascriptStatus === "failed");
for (const item of failures) addSet(categoryFunctions, "PIPELINE_DEFECT", item.entityId);
const gapCategories = [...categoryFunctions].map(([code, functions]) => ({ code,
  description: categoryDescription(code), functionCount: functions.size,
  examples: [...functions].sort(compareEntityId).slice(0, 8),
  reasons: [...(categoryReasons.get(code) ?? [])].sort() })).sort((a, b) =>
    b.functionCount - a.functionCount || a.code.localeCompare(b.code));
const kindRows = [...unsupportedKinds.values()].map((item) => ({ kind: item.kind,
  functionCount: item.functions.size, operationCount: item.operations,
  examples: item.examples.sort(compareEntityId) })).sort((a, b) =>
    b.functionCount - a.functionCount || b.operationCount - a.operationCount || a.kind.localeCompare(b.kind));

const unsigned = { schemaVersion: 1, kind: "javascript-gap-assessment", source: {
    manifest: relative(process.cwd(), manifestPath), artifactId: manifest.artifact?.artifactId ?? null,
    sirSnapshotId: manifest.snapshotId ?? manifest.sirSnapshotId ?? null,
    abcVersion: manifest.artifact?.abcVersion ?? null, recoveryContextId: context?.contextId ?? null },
  coverage: { functions: functionResults.length,
    operations: functionResults.reduce((sum, item) => sum + item.operations, 0),
    javascript: countBy(functionResults, (item) => item.javascriptStatus),
    lowLevel: countBy(functionResults, (item) => item.lowLevelStatus) },
  gapCategories, unsupportedOperationKinds: kindRows,
  failures: failures.map((item) => ({ entityId: item.entityId, stage: item.failure.stage,
    message: item.failure.message })), functionResults };
const report = { ...unsigned, reportId: `sha256:${createHash("sha256").update(canonicalJson(unsigned)).digest("hex")}` };
const output = resolve(outputArgument);
await mkdir(dirname(output), { recursive: true });
await writeFile(output, `${JSON.stringify(report, null, 2)}\n`, "utf8");
process.stdout.write(`${JSON.stringify({ output: relative(process.cwd(), output), reportId: report.reportId,
  coverage: report.coverage, gapCategories: report.gapCategories,
  topUnsupportedOperationKinds: report.unsupportedOperationKinds.slice(0, 15), failures: report.failures }, null, 2)}\n`);

function parseArguments(args) {
  let manifestArgument; let outputArgument; let contextArgument;
  for (let index = 0; index < args.length; index++) {
    const value = args[index];
    if (value === "--output") outputArgument = args[++index];
    else if (value === "--context") contextArgument = args[++index];
    else if (value?.startsWith("-")) throw new Error(`Unknown option ${value}.`);
    else if (manifestArgument === undefined) manifestArgument = value;
    else throw new Error(`Unexpected argument ${value}.`);
  }
  if (manifestArgument === undefined || outputArgument === undefined) {
    throw new Error("usage: report-javascript-gaps.mjs <sir-shard-manifest.json> [--context <context.json>] --output <report.json>");
  }
  return { manifestArgument, outputArgument, contextArgument };
}

function reasonCategory(reason) {
  if (reason.startsWith("Unsupported JavaScript operation kinds:")) return "OPERATION_EMISSION";
  if (reason.startsWith("The JavaScript adapter requires recovered")) return "REGION_RECOVERY";
  if (reason.startsWith("Nested control-flow regions")) return "NESTED_REGION_EMISSION";
  if (reason.startsWith("The CFG has an unsupported transfer")) return "TRANSFER_EMISSION";
  if (reason.includes("critical-edge copy") || reason.includes("unresolved Phi") || reason.startsWith("Phi copies"))
    return "PHI_PLACEMENT";
  if (reason.startsWith("Control.If")) return "CONDITION_EMISSION";
  if (reason.startsWith("Hidden dynamic ABI parameter") || reason.startsWith("Target ") ||
      reason.includes("backend function graph") || reason.includes("reviewed semantics")) return "INPUT_CAPABILITY";
  if (reason.startsWith("Used constant type")) return "LITERAL_EMISSION";
  if (reason.startsWith("Dyn.ToNumeric")) return "EXPRESSION_PATTERN";
  return "OTHER";
}

function categoryDescription(code) {
  return ({ OPERATION_EMISSION: "The target-code emitter has no reviewed mapping for one or more SIR operations.",
    REGION_RECOVERY: "One or more control-flow regions remain degraded or unsupported.",
    NESTED_REGION_EMISSION: "Recovered nested regions cannot yet be emitted recursively.",
    TRANSFER_EMISSION: "One or more CFG transfers have no target-language statement mapping.",
    PHI_PLACEMENT: "SSA edge copies cannot yet be placed safely in the selected structured form.",
    CONDITION_EMISSION: "The condition is outside the currently reviewed comparison pattern.",
    INPUT_CAPABILITY: "The function input, ABI, graph, or semantic state is outside the current capability gate.",
    LITERAL_EMISSION: "A used constant has no reviewed JavaScript literal representation.",
    EXPRESSION_PATTERN: "An expression sequence is outside the currently reviewed fusion pattern.",
    PIPELINE_DEFECT: "A pipeline invariant failed and needs an implementation fix.",
    OTHER: "The JavaScript adapter reported an uncategorized limitation." })[code];
}

function normalizeReason(reason) {
  if (reason.startsWith("Unsupported JavaScript operation kinds: "))
    return "One or more SIR operation kinds have no reviewed JavaScript emission rule.";
  if (reason.startsWith("Control.If ")) return "Control.If is outside the reviewed comparison-versus-zero pattern.";
  if (reason.startsWith("Dyn.ToNumeric ")) return "Dyn.ToNumeric is outside the reviewed adjacent Increment pattern.";
  if (reason.startsWith("Used constant type ")) return "A used constant type has no reviewed JavaScript literal mapping.";
  if (reason.startsWith("Hidden dynamic ABI parameter ")) return "A hidden dynamic ABI parameter is used.";
  return reason;
}

function countBy(items, keyOf) {
  const result = {};
  for (const item of items) { const key = keyOf(item); result[key] = (result[key] ?? 0) + 1; }
  return Object.fromEntries(Object.entries(result).sort(([left], [right]) => left.localeCompare(right)));
}

function addSet(map, key, value) {
  const values = map.get(key) ?? new Set(); values.add(value); map.set(key, values);
}

function compareEntityId(left, right) { return Number(left) - Number(right) || left.localeCompare(right); }

function canonicalJson(value) {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  throw new Error(`Unsupported report value ${typeof value}.`);
}
