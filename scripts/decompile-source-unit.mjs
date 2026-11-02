#!/usr/bin/env node
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { DecompilerSessionService } from "../packages/application/dist/src/index.js";

const options = parseArguments(process.argv.slice(2));
const catalog = JSON.parse(await readFile(resolve(options.catalog), "utf8"));
if (catalog?.schemaVersion !== 1 || catalog?.kind !== "source-unit-catalog" || !Array.isArray(catalog.units)) {
  throw new Error(`Expected a source-unit-catalog v1 document: ${options.catalog}`);
}
const matches = catalog.units.filter((unit) => options.key !== undefined
  ? unit.sourceUnitKey === options.key : unit.logicalPath === options.path);
if (matches.length !== 1) throw new Error(`Source-unit selector matched ${matches.length} units`);
const sourceUnit = matches[0];
const service = new DecompilerSessionService();
const result = await service.decompileSourceUnit({ abcPath: resolve(options.abc), catalog,
  sourceUnitKey: sourceUnit.sourceUnitKey,
  ...(options.worker === undefined ? {} : { workerPath: resolve(options.worker) }) }, (progress) => {
    if (progress.stage === "release" || progress.stage === "print" || progress.completedFunctions % 10 === 0) {
      process.stderr.write(`decompile ${progress.stage}: ${progress.completedFunctions}/${progress.totalFunctions}\n`);
    }
  });
await writeAtomic(resolve(options.output), result.text);
if (options.report !== undefined) await writeAtomic(resolve(options.report), `${JSON.stringify(result, null, 2)}\n`);
process.stdout.write(`${JSON.stringify({ output: resolve(options.output), sourceUnitKey: result.sourceUnitKey,
  logicalPath: result.logicalPath, sourceId: result.sourceId, status: result.status, syntax: result.syntax.status,
  coverage: result.coverage, failures: result.failures.length, metrics: result.metrics }, null, 2)}\n`);

async function writeAtomic(path, value) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, value, "utf8");
  await rename(temporary, path);
}

function parseArguments(args) {
  let abc; let catalog; let key; let path; let output; let report; let worker;
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (value === "--catalog") catalog = args[++index];
    else if (value === "--key") key = args[++index];
    else if (value === "--path") path = args[++index];
    else if (value === "--output") output = args[++index];
    else if (value === "--report") report = args[++index];
    else if (value === "--worker") worker = args[++index];
    else if (value?.startsWith("-")) throw new Error(`Unknown option ${value}`);
    else if (abc === undefined) abc = value;
    else throw new Error(`Unexpected argument ${value}`);
  }
  if (abc === undefined || catalog === undefined || output === undefined || (key === undefined) === (path === undefined)) {
    throw new Error("usage: decompile-source-unit.mjs <input.abc> --catalog <source-units.json> " +
      "(--key <SourceUnitKey> | --path <logical-path>) --output <source.js> [--report <result.json>] [--worker <path>]");
  }
  return { abc, catalog, key, path, output, report, worker };
}
