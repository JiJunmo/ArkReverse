#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { analyzeSir, buildSirAst, scheduleSir, structureSir } from "../packages/sir/dist/src/index.js";
import { printJavaScriptSource, printLowLevelSource, validateJavaScriptSource,
  validateLowLevelSource } from "../packages/printer/dist/src/index.js";

const [inputArgument, outputArgument] = process.argv.slice(2);
if (inputArgument === undefined || outputArgument === undefined) {
  console.error("usage: render-sir-function.mjs <sir-function-shard.json> <output-prefix>");
  process.exitCode = 2;
} else {
  const input = resolve(inputArgument);
  const output = resolve(outputArgument);
  const program = JSON.parse(await readFile(input, "utf8"));
  const analysis = analyzeSir(program);
  const schedule = scheduleSir(program, analysis);
  const structure = structureSir(program, analysis, schedule);
  const ast = buildSirAst(program, analysis, schedule, structure);
  const lowLevel = printLowLevelSource(program, ast);
  const javascript = printJavaScriptSource(program, ast);
  const lowErrors = validateLowLevelSource(lowLevel, program, ast);
  const javascriptErrors = validateJavaScriptSource(javascript, program, ast);
  if (lowErrors.length > 0 || javascriptErrors.length > 0) {
    throw new Error([...lowErrors, ...javascriptErrors].join("\n"));
  }
  await Promise.all([
    writeFile(`${output}.llir.txt`, lowLevel.text, "utf8"),
    writeFile(`${output}.js`, javascript.text, "utf8"),
    writeFile(`${output}.report.json`, `${JSON.stringify({
      input,
      sirId: program.sirId,
      analysisId: analysis.analysisId,
      scheduleId: schedule.scheduleId,
      structureId: structure.structureId,
      astId: ast.astId,
      lowLevel: { sourceId: lowLevel.sourceId, status: lowLevel.status, coverage: lowLevel.coverage },
      javascript: { sourceId: javascript.sourceId, status: javascript.status, coverage: javascript.coverage },
      structureCoverage: structure.coverage,
      astCoverage: ast.coverage,
    }, null, 2)}\n`, "utf8"),
  ]);
  console.log(JSON.stringify({ output, lowLevel: lowLevel.status, javascript: javascript.status,
    structure: structure.coverage, ast: ast.coverage }, null, 2));
}
