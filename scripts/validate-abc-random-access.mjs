#!/usr/bin/env node
import { isDeepStrictEqual } from "node:util";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { AbcRandomAccessSession, RawFunctionShardReader } from "../packages/abckit/dist/src/index.js";

const options = parseArguments(process.argv.slice(2));
const abcPath = resolve(options.abc);
const manifestPath = resolve(options.rawManifest);
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
if (manifest?.schemaVersion !== 1 || manifest?.kind !== "raw-snapshot-shard-set" ||
    !Array.isArray(manifest?.functions) || typeof manifest?.artifact?.artifactId !== "string") {
  throw new Error(`Expected a raw-snapshot-shard-set v1 manifest: ${manifestPath}`);
}
const selected = options.entityIds.length === 0
  ? evenlySpaced(manifest.functions, Math.min(options.samples, manifest.functions.length))
  : options.entityIds.map((entityId) => {
      const descriptor = manifest.functions.find((item) => item.entityId === entityId);
      if (descriptor === undefined) throw new Error(`Function ${entityId} is absent from the Raw manifest`);
      return descriptor;
    });
const reader = new RawFunctionShardReader(resolve(dirname(manifestPath), manifest.storage?.root ?? "."));
const session = await AbcRandomAccessSession.open(abcPath, {
  locators: selected.map((item) => ({ entityKey: item.entityKey, entityId: item.entityId,
    recordEntityId: item.classEntityId })),
  requestTimeoutMs: options.timeoutMs,
});
if (session.artifactId !== manifest.artifact.artifactId) {
  await session.close(); await reader.close();
  throw new Error("ABC input and Raw snapshot describe different artifacts");
}

const startedAt = performance.now();
let pages = 0; let instructions = 0; let maximumHeapBytes = process.memoryUsage().heapUsed;
try {
  for (let index = 0; index < selected.length; index += 1) {
    const descriptor = selected[index];
    const expected = JSON.parse((await reader.read(descriptor)).toString("utf8"));
    const actualInstructions = [];
    let offset = 0; let first = null;
    while (first === null || first.function.code?.decode.page.hasMore === true) {
      const page = await session.readFunctionPage(descriptor.entityKey, {
        instructionOffset: offset, instructionLimit: 1000, includeCodeBytes: first === null,
      });
      first ??= page;
      const values = page.function.code?.decode.instructions ?? [];
      actualInstructions.push(...values); instructions += values.length; pages += 1;
      offset += values.length;
      if (page.function.code === null || !page.function.code.decode.page.hasMore) break;
      if (values.length === 0) throw new Error(`Pagination made no progress for function ${descriptor.entityId}`);
    }
    const actual = first.function.code === null ? first.function : {
      ...first.function,
      code: { ...first.function.code,
        decode: { ...first.function.code.decode, instructions: actualInstructions } },
    };
    if (!isDeepStrictEqual(projectNative(actual), projectNative(expected))) {
      throw new Error(`Random-access function ${descriptor.entityId} differs from the old Raw snapshot`);
    }
    maximumHeapBytes = Math.max(maximumHeapBytes, process.memoryUsage().heapUsed);
    if ((index + 1) % 100 === 0 || index + 1 === selected.length) {
      process.stderr.write(`random-access: ${index + 1}/${selected.length}\n`);
    }
  }
} finally {
  await Promise.all([session.close(), reader.close()]);
}
process.stdout.write(`${JSON.stringify({
  schemaVersion: 1,
  kind: "abc-random-access-validation",
  artifactId: session.artifactId,
  functionsInArtifact: manifest.functions.length,
  sampledFunctions: selected.length,
  pages,
  instructions,
  exactMatches: selected.length,
  elapsedMs: Math.round(performance.now() - startedAt),
  maximumNodeHeapBytes: maximumHeapBytes,
  randomAccessRequiredRawManifest: false,
  validationUsedOldRawSnapshot: true,
}, null, 2)}\n`);

function projectNative(value) {
  if (Array.isArray(value)) return value.map(projectNative);
  if (value === null || typeof value !== "object") return value;
  const output = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === "entityKey" || key.endsWith("EntityKey") ||
        ["instructionKey", "semantic", "semantics", "targets", "sourceLocation", "page"].includes(key)) continue;
    output[key] = projectNative(child);
  }
  return output;
}

function evenlySpaced(values, count) {
  if (count === 0) return [];
  if (count === values.length) return [...values];
  return Array.from({ length: count }, (_, index) => values[Math.floor(index * values.length / count)]);
}

function parseArguments(args) {
  let abc; let rawManifest; let samples = 1000; let timeoutMs = 30_000; const entityIds = [];
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (value === "--raw-manifest") rawManifest = args[++index];
    else if (value === "--samples") samples = integer(args[++index], "samples", 1, 100_000);
    else if (value === "--entity-id") entityIds.push(decimal(args[++index], "entity-id"));
    else if (value === "--timeout-ms") timeoutMs = integer(args[++index], "timeout-ms", 1, 600_000);
    else if (value?.startsWith("-")) throw new Error(`Unknown option ${value}`);
    else if (abc === undefined) abc = value;
    else throw new Error(`Unexpected argument ${value}`);
  }
  if (abc === undefined || rawManifest === undefined) {
    throw new Error("usage: validate-abc-random-access.mjs <file.abc> --raw-manifest <raw/manifest.json> [--samples 1000]");
  }
  return { abc, rawManifest, samples, timeoutMs, entityIds };
}

function integer(value, label, minimum, maximum) {
  if (typeof value !== "string" || !/^[0-9]+$/.test(value)) throw new Error(`${label} must be an integer`);
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum) {
    throw new Error(`${label} must be between ${minimum} and ${maximum}`);
  }
  return number;
}

function decimal(value, label) {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new Error(`${label} must be a canonical unsigned decimal integer`);
  }
  return value;
}
