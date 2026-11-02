#!/usr/bin/env node

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const args = parseArgs(process.argv.slice(2));
if (args.help || args.samples.length === 0) {
  printUsage();
  process.exitCode = args.help ? 0 : 2;
} else {
  const capturedAt = new Date().toISOString();
  const samples = [];
  for (const sample of args.samples) {
    samples.push(await captureSample(sample, args));
  }
  process.stdout.write(`${JSON.stringify({
    schemaVersion: 1,
    kind: "arkreverse-architecture-baseline",
    capturedAt,
    notes: [
      "stageElapsedMs is the sum of pipeline stage wall times; it is not CPU time",
      "wallClockMs includes pauses and retries between the first and last recorded stage",
      "a persisted RSS value of zero is reported as unavailable, not as a real measurement",
    ],
    samples,
  }, null, 2)}\n`);
}

async function captureSample(sample, args) {
  const projectRoot = resolve(sample.projectRoot);
  const project = await readJson(resolve(projectRoot, "project.json"));
  const pipeline = await selectPipeline(projectRoot, args.pipelineIds.get(sample.label));
  const pipelinePath = resolve(projectRoot, "analyses", pipeline.pipelineId, "pipeline.json");
  const representativePaths = args.representatives.get(sample.label) ?? [];
  const representatives = [];
  for (const projectRelativePath of representativePaths) {
    const absolutePath = resolveInside(projectRoot, projectRelativePath);
    const fileStat = await stat(absolutePath);
    if (!fileStat.isFile()) throw new Error(`representative is not a file: ${absolutePath}`);
    representatives.push({
      projectRelativePath,
      byteSize: fileStat.size,
      sha256: `sha256:${await hashFile(absolutePath)}`,
    });
  }

  const projectBytes = await directoryByteSize(projectRoot);
  const stages = pipeline.stages.map((stage) => ({
    name: stage.name,
    state: stage.state,
    elapsedMs: elapsedMs(stage.startedAt, stage.completedAt),
    outputByteSize: typeof stage.outputByteSize === "number" ? stage.outputByteSize : null,
    errorCode: stage.error?.code ?? null,
  }));
  const stageElapsedMs = stages.reduce((sum, stage) => sum + (stage.elapsedMs ?? 0), 0);
  const startedTimes = pipeline.stages
    .map((stage) => parseTime(stage.startedAt))
    .filter((value) => value !== null);
  const completedTimes = pipeline.stages
    .map((stage) => parseTime(stage.completedAt))
    .filter((value) => value !== null);
  const firstStartedAt = startedTimes.length === 0 ? null : Math.min(...startedTimes);
  const lastCompletedAt = completedTimes.length === 0 ? null : Math.max(...completedTimes);
  const rss = readPeakRss(resolve(projectRoot, "index.sqlite"), pipeline.stages);

  return {
    label: sample.label,
    projectRoot,
    projectId: project.projectId,
    projectName: project.name,
    pipelinePath: relative(projectRoot, pipelinePath),
    pipelineId: pipeline.pipelineId,
    pipelineState: pipeline.state,
    input: {
      sourcePath: pipeline.root.sourcePath,
      sourceName: pipeline.root.sourceName,
      artifactId: pipeline.root.artifactId,
      byteSize: pipeline.root.byteSize,
    },
    abcArtifacts: pipeline.abcArtifacts.map((artifact) => ({
      occurrencePath: artifact.occurrencePath,
      artifactId: artifact.artifactId,
      byteSize: artifact.byteSize,
      abcVersion: artifact.abcVersion,
      profileId: artifact.profileId,
    })),
    performance: {
      wallClockMs: firstStartedAt === null || lastCompletedAt === null
        ? null
        : lastCompletedAt - firstStartedAt,
      stageElapsedMs,
      peakWorkerRssBytes: rss.peakWorkerRssBytes,
      peakWorkerRssStatus: rss.status,
      peakWorkerRssReason: rss.reason,
    },
    storage: {
      measuredProjectBytes: projectBytes,
      pipelineRecordedBytes: pipeline.storage?.lastMeasurement?.totalBytes ?? null,
      pipelineRecordedCategories: pipeline.storage?.lastMeasurement?.categories ?? [],
    },
    stages,
    representativeSources: representatives,
  };
}

async function selectPipeline(projectRoot, requestedPipelineId) {
  if (requestedPipelineId !== undefined) {
    return readJson(resolve(projectRoot, "analyses", requestedPipelineId, "pipeline.json"));
  }
  const analysesRoot = resolve(projectRoot, "analyses");
  const candidates = [];
  for (const entry of await readdir(analysesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    try {
      candidates.push(await readJson(resolve(analysesRoot, entry.name, "pipeline.json")));
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  candidates.sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));
  if (candidates.length === 0) throw new Error(`no pipeline found under ${analysesRoot}`);
  return candidates[0];
}

function readPeakRss(databasePath, stages) {
  let database;
  try {
    database = new DatabaseSync(databasePath, { readOnly: true });
    const jobIds = stages
      .map((stage) => stage.jobId)
      .filter((jobId) => typeof jobId === "string");
    if (jobIds.length === 0) {
      return { peakWorkerRssBytes: null, status: "unavailable", reason: "pipeline has no job ids" };
    }
    const placeholders = jobIds.map(() => "?").join(",");
    const row = database.prepare(
      `SELECT max(peak_rss_bytes) AS peak FROM job_attempts WHERE job_id IN (${placeholders})`,
    ).get(...jobIds);
    const peak = Number(row?.peak ?? 0);
    if (!Number.isSafeInteger(peak) || peak <= 0) {
      return {
        peakWorkerRssBytes: null,
        status: "unavailable",
        reason: "legacy job attempts persisted zero RSS samples",
      };
    }
    return { peakWorkerRssBytes: peak, status: "measured", reason: null };
  } catch (error) {
    return {
      peakWorkerRssBytes: null,
      status: "unavailable",
      reason: `RSS query failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    database?.close();
  }
}

async function directoryByteSize(root) {
  let total = 0;
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop();
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = resolve(current, entry.name);
      if (entry.isDirectory()) {
        pending.push(path);
      } else if (entry.isFile()) {
        total += (await lstat(path)).size;
      }
    }
  }
  return total;
}

async function hashFile(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

function elapsedMs(startedAt, completedAt) {
  const start = parseTime(startedAt);
  const end = parseTime(completedAt);
  return start === null || end === null ? null : end - start;
}

function parseTime(value) {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function resolveInside(root, projectRelativePath) {
  if (isAbsolute(projectRelativePath)) {
    throw new Error(`representative path must be project-relative: ${projectRelativePath}`);
  }
  const path = resolve(root, projectRelativePath);
  const relativePath = relative(root, path);
  if (relativePath.startsWith("..") || isAbsolute(relativePath)) {
    throw new Error(`representative path escapes project: ${projectRelativePath}`);
  }
  return path;
}

function parseArgs(argv) {
  const samples = [];
  const pipelineIds = new Map();
  const representatives = new Map();
  let help = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") {
      help = true;
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`missing value after ${argument}`);
    if (argument === "--sample") {
      const [label, projectRoot] = splitAssignment(value, argument);
      samples.push({ label, projectRoot });
    } else if (argument === "--pipeline") {
      const [label, pipelineId] = splitAssignment(value, argument);
      pipelineIds.set(label, pipelineId);
    } else if (argument === "--representative") {
      const [label, path] = splitAssignment(value, argument);
      const paths = representatives.get(label) ?? [];
      paths.push(path);
      representatives.set(label, paths);
    } else {
      throw new Error(`unknown argument: ${argument}`);
    }
    index += 1;
  }
  const labels = new Set();
  for (const sample of samples) {
    if (labels.has(sample.label)) throw new Error(`duplicate sample label: ${sample.label}`);
    labels.add(sample.label);
  }
  for (const label of [...pipelineIds.keys(), ...representatives.keys()]) {
    if (!labels.has(label)) throw new Error(`unknown sample label: ${label}`);
  }
  return { help, samples, pipelineIds, representatives };
}

function splitAssignment(value, option) {
  const separator = value.indexOf("=");
  if (separator <= 0 || separator === value.length - 1) {
    throw new Error(`${option} expects LABEL=VALUE`);
  }
  return [value.slice(0, separator), value.slice(separator + 1)];
}

function printUsage() {
  process.stderr.write(`Usage:
  node scripts/capture-architecture-baseline.mjs \\
    --sample Browser=/path/to/browser.arkr \\
    --pipeline Browser=<pipeline-id> \\
    --representative Browser=analyses/<id>/abc/<id>/source-project/source/entry.js

Options may be repeated. Output is JSON on stdout. The command never writes to the project.
`);
}
