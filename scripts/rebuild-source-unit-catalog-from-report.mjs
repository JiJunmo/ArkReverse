#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { AbcRandomAccessSession } from "../packages/abckit/dist/src/index.js";
import { buildSourceUnitCatalog } from "../packages/source/dist/src/index.js";

const options = parseArguments(process.argv.slice(2));
const [manifest, report] = await Promise.all([
  readJson(resolve(options.manifest)),
  readJson(resolve(options.report)),
]);
validateInputs(manifest, report);

const functions = report.navigation.functions;
const recordEntityId = report.classEntityId;
const session = await AbcRandomAccessSession.open(resolve(options.abc), {
  ...(options.worker === undefined ? {} : { workerPath: resolve(options.worker) }),
  locators: functions.map((fn) => ({ entityKey: fn.rawEntityKey, entityId: fn.entityId, recordEntityId })),
  requestTimeoutMs: 120_000,
});
try {
  if (session.artifactId !== manifest.artifactId) throw new Error("Project report belongs to another ABC artifact");
  const rawFunctions = [];
  for (const fn of functions) {
    const page = await session.readFunctionPage(fn.rawEntityKey, { instructionLimit: 1 });
    const method = page.function;
    rawFunctions.push({
      entityId: method.entityId,
      entityKey: fn.rawEntityKey,
      classEntityId: recordEntityId,
      name: method.name,
      hasBody: method.code !== null,
      instructionCount: method.code?.decode.page.total ?? 0,
      totalCodeBytes: method.code?.byteLength ?? "0",
      debug: { sourceFile: method.debug?.sourceFile ?? null, lineStart: method.debug?.lineStart ?? null },
    });
  }
  const catalog = buildSourceUnitCatalog({
    artifactId: manifest.artifactId,
    rawSnapshotId: manifest.rawSnapshotId,
    recoveryContextId: manifest.recoveryContextId,
    classes: [{ entityId: recordEntityId, name: report.moduleName, module: true }],
    functions: rawFunctions,
    context: report.navigation,
  });
  await writeAtomic(resolve(options.output), `${JSON.stringify(catalog)}\n`);
  process.stdout.write(`${JSON.stringify({ output: resolve(options.output), catalogId: catalog.catalogId,
    status: catalog.status, counts: catalog.counts, units: catalog.units.map((unit) => ({
      sourceUnitKey: unit.sourceUnitKey, logicalPath: unit.logicalPath,
      moduleRecordEntityId: unit.moduleRecordEntityId,
    })) }, null, 2)}\n`);
} finally {
  await session.close();
}

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

async function writeAtomic(path, value) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, value, "utf8");
  await rename(temporary, path);
}

function validateInputs(manifest, report) {
  if (typeof manifest?.artifactId !== "string" || typeof manifest?.rawSnapshotId !== "string" ||
      typeof manifest?.recoveryContextId !== "string") {
    throw new Error("Expected a source-project manifest with artifact and analysis identities");
  }
  if (typeof report?.classEntityId !== "string" || typeof report?.moduleName !== "string" ||
      !Array.isArray(report?.navigation?.functions) || !Array.isArray(report?.navigation?.classBuffers) ||
      !Array.isArray(report?.navigation?.modules)) {
    throw new Error("Expected a source-project file report with compact navigation facts");
  }
  if (report.navigation.functions.length === 0) throw new Error("Source report contains no functions");
  for (const fn of report.navigation.functions) {
    if (typeof fn?.rawEntityKey !== "string" || typeof fn?.entityId !== "string") {
      throw new Error("Source report contains an invalid function locator");
    }
  }
}

function parseArguments(args) {
  let abc; let manifest; let report; let output; let worker;
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (value === "--manifest") manifest = args[++index];
    else if (value === "--report") report = args[++index];
    else if (value === "--output") output = args[++index];
    else if (value === "--worker") worker = args[++index];
    else if (value?.startsWith("-")) throw new Error(`Unknown option ${value}`);
    else if (abc === undefined) abc = value;
    else throw new Error(`Unexpected argument ${value}`);
  }
  if (abc === undefined || manifest === undefined || report === undefined || output === undefined) {
    throw new Error("usage: rebuild-source-unit-catalog-from-report.mjs <input.abc> --manifest <manifest.json> " +
      "--report <source-report.json> --output <source-units.json> [--worker <path>]");
  }
  return { abc, manifest, report, output, worker };
}
