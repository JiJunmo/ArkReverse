#!/usr/bin/env node
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { indexBaselineV2 } from "../packages/application/dist/src/index.js";
import { IndexService } from "../packages/indexer/dist/src/index.js";

const options = parseArguments(process.argv.slice(2));
const abcPath = resolve(options.abc);
const catalogPath = resolve(options.catalog);
const databasePath = resolve(options.database);
const catalog = JSON.parse(await readFile(catalogPath, "utf8"));
const index = await IndexService.open(databasePath, { projectId: options.projectId });
const startedAt = performance.now();
let lastReported = 0;
try {
  const summary = await indexBaselineV2(index, {
    abcPath,
    catalog,
    profileBuildId: options.profileBuildId,
    parserBuildId: options.parserBuildId,
    baselinePolicyVersion: options.policyVersion,
    resume: options.resume,
  }, (progress) => {
    if (progress.completedFunctions - lastReported >= options.progressEvery ||
        progress.completedFunctions === progress.totalFunctions) {
      lastReported = progress.completedFunctions;
      process.stderr.write(`baseline-index: ${progress.completedFunctions}/${progress.totalFunctions}\n`);
    }
  });
  index.compact();
  const databaseBytes = (await stat(databasePath)).size;
  process.stdout.write(`${JSON.stringify({
    schemaVersion: 1,
    kind: "abc-baseline-index-report",
    abcPath,
    catalogPath,
    databasePath,
    elapsedMs: Math.round(performance.now() - startedAt),
    databaseBytes,
    ...summary,
  }, null, 2)}\n`);
} finally {
  index.close();
}

function parseArguments(args) {
  let abc; let catalog; let database; let profileBuildId; let parserBuildId;
  let projectId = "baseline-validation"; let policyVersion = 1; let progressEvery = 1000; let resume = true;
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (value === "--catalog") catalog = args[++index];
    else if (value === "--database") database = args[++index];
    else if (value === "--profile-build") profileBuildId = args[++index];
    else if (value === "--parser-build") parserBuildId = args[++index];
    else if (value === "--project-id") projectId = requiredText(args[++index], "project-id");
    else if (value === "--policy-version") policyVersion = positiveInteger(args[++index], "policy-version");
    else if (value === "--progress-every") progressEvery = positiveInteger(args[++index], "progress-every");
    else if (value === "--fresh") resume = false;
    else if (value?.startsWith("-")) throw new Error(`Unknown option ${value}`);
    else if (abc === undefined) abc = value;
    else throw new Error(`Unexpected argument ${value}`);
  }
  if (abc === undefined || catalog === undefined || database === undefined ||
      profileBuildId === undefined || parserBuildId === undefined) {
    throw new Error("usage: index-abc-baseline.mjs <file.abc> --catalog <source-units.json> " +
      "--database <index.sqlite> --profile-build <id> --parser-build <id> [--fresh]");
  }
  return { abc, catalog, database, profileBuildId: requiredText(profileBuildId, "profile-build"),
    parserBuildId: requiredText(parserBuildId, "parser-build"), projectId, policyVersion, progressEvery, resume };
}

function requiredText(value, label) {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${label} must be non-empty`);
  return value;
}

function positiveInteger(value, label) {
  if (typeof value !== "string" || !/^[1-9][0-9]*$/.test(value)) throw new Error(`${label} must be positive`);
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new Error(`${label} exceeds the safe integer range`);
  return number;
}
