#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { DecompilerSessionService } from "../packages/application/dist/src/index.js";

if (typeof global.gc !== "function") {
  throw new Error("Run this benchmark with node --expose-gc so released worksets can be measured");
}
const options = parseArguments(process.argv.slice(2));
const catalog = JSON.parse(await readFile(resolve(options.catalog), "utf8"));
const matches = catalog.units.filter((unit) => options.key !== undefined
  ? unit.sourceUnitKey === options.key : unit.logicalPath === options.path);
if (matches.length !== 1) throw new Error(`Source-unit selector matched ${matches.length} units`);
const sourceUnit = matches[0];
const service = new DecompilerSessionService();
const request = { abcPath: resolve(options.abc), catalog, sourceUnitKey: sourceUnit.sourceUnitKey,
  ...(options.worker === undefined ? {} : { workerPath: resolve(options.worker) }) };

let warmup = await service.decompileSourceUnit(request);
const expectedSourceId = warmup.sourceId;
warmup = null;
await collectReleasedMemory();
const baseline = process.memoryUsage();
const samples = [];
for (let index = 0; index < options.runs; index += 1) {
  let peakRss = process.memoryUsage().rss;
  let result = await service.decompileSourceUnit(request,
    () => { peakRss = Math.max(peakRss, process.memoryUsage().rss); });
  if (result.sourceId !== expectedSourceId) throw new Error("Repeated decompilation produced another source identity");
  const sample = { run: index + 1, durationMs: result.metrics.durationMs, peakRss,
    releasedRss: 0, releasedHeapUsed: 0 };
  result = null;
  const released = await collectReleasedMemory();
  sample.releasedRss = released.rss;
  sample.releasedHeapUsed = released.heapUsed;
  samples.push(sample);
}

const durations = samples.map((item) => item.durationMs).sort((left, right) => left - right);
const releasedRss = samples.map((item) => item.releasedRss);
process.stdout.write(`${JSON.stringify({ schemaVersion: 1, kind: "decompiler-session-lifecycle-benchmark",
  abcPath: resolve(options.abc), sourceUnitKey: sourceUnit.sourceUnitKey, logicalPath: sourceUnit.logicalPath,
  sourceId: expectedSourceId, warmupRuns: 1, measuredRuns: options.runs, baseline,
  durationMs: { min: durations[0], median: percentile(durations, 0.5), p95: percentile(durations, 0.95),
    max: durations.at(-1) },
  released: { minRss: Math.min(...releasedRss), maxRss: Math.max(...releasedRss),
    rssGrowth: samples.at(-1).releasedRss - samples[0].releasedRss,
    heapGrowth: samples.at(-1).releasedHeapUsed - samples[0].releasedHeapUsed },
  first: samples[0], last: samples.at(-1), samples,
}, null, 2)}\n`);

async function collectReleasedMemory() {
  global.gc();
  global.gc();
  await new Promise((done) => setImmediate(done));
  return process.memoryUsage();
}

function percentile(sorted, fraction) {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1))];
}

function parseArguments(args) {
  let abc; let catalog; let key; let path; let worker; let runs = 20;
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (value === "--catalog") catalog = args[++index];
    else if (value === "--key") key = args[++index];
    else if (value === "--path") path = args[++index];
    else if (value === "--worker") worker = args[++index];
    else if (value === "--runs") runs = Number(args[++index]);
    else if (value?.startsWith("-")) throw new Error(`Unknown option ${value}`);
    else if (abc === undefined) abc = value;
    else throw new Error(`Unexpected argument ${value}`);
  }
  if (abc === undefined || catalog === undefined || (key === undefined) === (path === undefined) ||
      !Number.isSafeInteger(runs) || runs < 1 || runs > 1000) {
    throw new Error("usage: node --expose-gc scripts/benchmark-decompiler-session.mjs <input.abc> " +
      "--catalog <source-units.json> (--key <key>|--path <path>) [--worker <path>] [--runs <1..1000>]");
  }
  return { abc, catalog, key, path, worker, runs };
}
