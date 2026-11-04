#!/usr/bin/env node

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, lstat, mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { cpus, platform, arch, release, totalmem } from "node:os";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { HeadlessProjectSession, LightweightProjectPreparationService,
  ProjectService } from "../packages/application/dist/src/index.js";

const execFileAsync = promisify(execFile);
async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (!options.prepared) await refuseExistingProject(options.project);
  const sampler = new RssSampler();
  await sampler.start();
  const capturedAt = new Date().toISOString();
  let project;
  let session;
  try {
  let readyElapsedMs; let preparationMetrics; let preparationArtifacts;
  let directoryReadyBeforeIndex = true;
  if (options.prepared) {
    const history = await preparedTiming(options.project);
    readyElapsedMs = history.firstUsableElapsedMs; preparationMetrics = history.metrics;
    preparationArtifacts = history.artifacts; directoryReadyBeforeIndex = history.directoryReadyBeforeIndex;
  } else {
    const preparationStartedAt = performance.now();
    let readyAt = null; let lastProgressAt = 0;
    project = await ProjectService.create(options.project, { name: options.label });
    const preparation = await measure(sampler, "preparation", () =>
      new LightweightProjectPreparationService(project).prepare({ inputPath: options.input,
        workerPath: options.worker, buildIndex: true }, progress => {
        if (progress.stage === "ready" && readyAt === null) readyAt = rounded(performance.now() - preparationStartedAt);
        const now = performance.now();
        const verboseStage = progress.stage === "catalog" || progress.stage === "index";
        if (!verboseStage || now - lastProgressAt >= 5_000 || progress.completed === progress.total) {
          process.stderr.write(`[${options.label}] ${progress.stage}: ${progress.message} ` +
            `(${progress.completed}/${progress.total})\n`);
          lastProgressAt = now;
        }
      }));
    if (readyAt === null) throw new Error("Preparation never published the ready stage");
    readyElapsedMs = readyAt; preparationMetrics = preparation.metrics;
    preparationArtifacts = preparation.value.artifacts.map(item => ({ occurrencePath: item.occurrencePath,
      sourceUnits: item.sourceUnits, classes: item.classes, functions: item.functions, baseline: item.baseline }));
    directoryReadyBeforeIndex = preparation.value.directoryReadyBeforeIndex;
    await project.close(); project = undefined;
  }

  const coldOpen = await measure(sampler, "cold-project-open", () =>
    HeadlessProjectSession.open(options.project, { workerPath: options.worker }));
  session = coldOpen.value;
  const summary = session.summary;
  const representative = selectSourceUnit(session, options.representative);
  await session.close(); session = undefined;

  const hotOpen = await measure(sampler, "hot-project-open", () =>
    HeadlessProjectSession.open(options.project, { workerPath: options.worker }));
  session = hotOpen.value;
  const coldSource = await measure(sampler, "cold-source", () =>
    session.getSource({ sourceUnitKey: representative.sourceUnitKey }));
  const hotSource = await measure(sampler, "hot-source", () =>
    session.getSource({ sourceUnitKey: representative.sourceUnitKey }));
  if (coldSource.value.result.sourceId !== hotSource.value.result.sourceId) {
    throw new Error("Cold and hot source identities differ");
  }
  const selectedFunction = selectFunction(representative, options.functionName);
  const panda = await measure(sampler, "panda-page", () => session.pandaPage({
    functionEntityKey: selectedFunction.entityKey, instructionOffset: 0, instructionLimit: 200 }));
  const searchTerm = options.search ?? selectedFunction.displayName;
  const search = await measure(sampler, "index-search", async () => session.searchIndex(searchTerm, { limit: 100 }));
  const xref = await measure(sampler, "xref", async () =>
    session.findReferences(selectedFunction.entityKey, "both", 200));
  // Repeat only cheap interactive operations, never whole-application generation.
  const hotSamples = {};
  for (const [name, action] of Object.entries({
    source: () => session.getSource({ sourceUnitKey: representative.sourceUnitKey }),
    search: () => session.searchIndex(searchTerm, { limit: 100 }),
    references: () => session.findReferences(selectedFunction.entityKey, "both", 200),
  })) {
    const values = [];
    for (let i = 0; i < 20; i++) { const start = performance.now(); await action(); values.push(performance.now() - start); }
    values.sort((a, b) => a - b);
    hotSamples[name] = { samples: values.length, p50Ms: rounded(values[9]), p95Ms: rounded(values[18]), maxMs: rounded(values[19]) };
  }
  const packageRoots = await session.files.roots();
  const packageTree = await measure(sampler, "package-tree", () => session.files.list({
    containerId: session.files.rootContainerId(packageRoots[0].rootId), limit: 100 }));
  const appInfo = await measure(sampler, "app-info", () => session.appInfo.get());
  const resourcePage = await measure(sampler, "resource-page", () => session.packageResources.list({ limit: 20 }));
  const config = appInfo.value.configurations.find(item => item.status === "parsed");
  if (config === undefined || !appInfo.value.modules.length) throw new Error("Representative package configuration is missing");
  const configPreview = await measure(sampler, "configuration-preview", () => session.files.read(config.fileId));
  let fullExport = null;
  if (options.exportDirectory !== undefined) {
    let lastExportAt = 0;
    const measured = await measure(sampler, "full-source-export", () => session.exportSources({
      destination: options.exportDirectory, concurrency: options.concurrency, resume: true }, progress => {
      const now = performance.now();
      if (now - lastExportAt >= 5_000 || progress.completedUnits === progress.totalUnits) {
        process.stderr.write(`[${options.label}] export: ${progress.completedUnits}/${progress.totalUnits}\n`);
        lastExportAt = now;
      }
    }));
    fullExport = { metrics: measured.metrics, result: measured.value,
      directoryBytes: await directoryByteSize(options.exportDirectory) };
  }
  const projectBytes = await directoryByteSize(options.project);
  const sourceHash = await hashText(coldSource.value.result.text);
  const report = { schemaVersion: 1, kind: "headless-release-gate-sample",
    capturedAt, label: options.label, input: options.input, projectRoot: options.project,
    inputBytes: (await lstat(options.input)).size, worker: options.worker,
    firstUsableElapsedMs: readyElapsedMs, preparation: { metrics: preparationMetrics,
      artifacts: preparationArtifacts, reusedPreparedProject: options.prepared }, summary, projectBytes,
    representative: { logicalPath: representative.logicalPath, sourceUnitKey: representative.sourceUnitKey,
      function: selectedFunction, sourceId: coldSource.value.result.sourceId, sourceSha256: sourceHash,
      coverage: coldSource.value.result.coverage },
    interactive: { coldProjectOpen: coldOpen.metrics, hotProjectOpen: hotOpen.metrics,
      coldSource: { ...coldSource.metrics, cacheStatus: coldSource.value.cacheStatus,
        lookupDurationMs: coldSource.value.lookupDurationMs },
      hotSource: { ...hotSource.metrics, cacheStatus: hotSource.value.cacheStatus,
        lookupDurationMs: hotSource.value.lookupDurationMs },
      panda: { ...panda.metrics, returned: panda.value.page.returned,
        totalInstructions: panda.value.page.total },
      search: { ...search.metrics, query: searchTerm, results: search.value.items.length,
        truncated: search.value.truncated },
      xref: { ...xref.metrics, results: xref.value.items.length, truncated: xref.value.truncated } },
    packageInvestigation: {
      roots: packageRoots.length,
      tree: { ...packageTree.metrics, returned: packageTree.value.items.length, hasMore: packageTree.value.hasMore },
      appInfo: { ...appInfo.metrics, modules: appInfo.value.modules.map(item => ({ name: item.name,
        bundleName: item.app.bundleName, mainElement: item.mainElement, components: item.components.length })),
        scopeComplete: appInfo.value.scopeComplete, diagnostics: appInfo.value.diagnostics },
      configurationPreview: { ...configPreview.metrics, path: config.path, bytes: configPreview.value.bytes.length },
      resources: { ...resourcePage.metrics, returned: resourcePage.value.items.length,
        total: resourcePage.value.total, scopeComplete: resourcePage.value.scopeComplete,
        indexes: resourcePage.value.indexes.map(item => ({ format: item.format, status: item.status, resourceCount: item.resourceCount })),
        diagnostics: resourcePage.value.diagnostics },
    },
    hotSamples, host: { platform: platform(), arch: arch(), release: release(), cpu: cpus()[0]?.model,
      memoryBytes: totalmem(), node: process.version },
    fullExport, rssSampling: sampler.summary(),
    invariants: { coldHotSourceIdentityEqual: true,
      noLegacyAnalysisDirectory: !(await exists(resolve(options.project, "analyses"))),
      directoryReadyBeforeIndex },
  };
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (options.output === undefined) process.stdout.write(serialized);
  else {
    await atomicWrite(options.output, serialized);
    process.stdout.write(`${JSON.stringify({ kind: report.kind, label: report.label,
      output: options.output, firstUsableElapsedMs: report.firstUsableElapsedMs,
      preparationElapsedMs: report.preparation.metrics.durationMs, projectBytes: report.projectBytes,
      fullExportElapsedMs: report.fullExport?.metrics.durationMs ?? null })}\n`);
  }
  } finally {
    await session?.close().catch(() => undefined);
    await project?.close().catch(() => undefined);
    await sampler.stop();
  }
}

async function measure(samplerInstance, name, operation) {
  samplerInstance.beginPhase(name);
  const startedAt = performance.now();
  try {
    const value = await operation();
    await samplerInstance.sampleNow();
    return { value, metrics: { durationMs: rounded(performance.now() - startedAt),
      ...samplerInstance.endPhase(name) } };
  } catch (error) {
    samplerInstance.endPhase(name); throw error;
  }
}

class RssSampler {
  #timer = null;
  #sampling = false;
  #psAvailable = true;
  #phase = null;
  #global = emptyRss();
  #phases = new Map();

  async start() {
    await this.sampleNow();
    this.#timer = setInterval(() => { void this.sampleNow(); }, 250);
    this.#timer.unref();
  }

  async stop() {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
    await this.sampleNow();
  }

  beginPhase(name) {
    if (this.#phase !== null) throw new Error(`RSS phase already active: ${this.#phase}`);
    this.#phase = name; this.#phases.set(name, emptyRss());
    this.#recordCore(process.memoryUsage().rss);
  }

  endPhase(name) {
    if (this.#phase !== name) throw new Error(`RSS phase mismatch: ${name}`);
    const value = this.#phases.get(name); this.#phase = null;
    return value ?? emptyRss();
  }

  async sampleNow() {
    this.#recordCore(process.memoryUsage().rss);
    if (this.#sampling || !this.#psAvailable) return;
    this.#sampling = true;
    try {
      const { stdout } = await execFileAsync("/bin/ps", ["-axo", "pid=,ppid=,rss=,command="],
        { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
      let combined = 0; let peakWorker = 0; let workers = 0;
      for (const line of stdout.split("\n")) {
        const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
        if (match === null || Number(match[2]) !== process.pid || !match[4].includes("arkr-raw-inspect")) continue;
        const rss = Number(match[3]) * 1024; combined += rss; peakWorker = Math.max(peakWorker, rss); workers += 1;
      }
      this.#recordNative(combined, peakWorker, workers);
    } catch {
      this.#psAvailable = false;
    } finally { this.#sampling = false; }
  }

  summary() { return { intervalMs: 250, psAvailable: this.#psAvailable, ...this.#global,
    phases: Object.fromEntries(this.#phases) }; }

  #recordCore(value) {
    this.#global.peakCoreRssBytes = Math.max(this.#global.peakCoreRssBytes, value);
    if (this.#phase !== null) {
      const phase = this.#phases.get(this.#phase); phase.peakCoreRssBytes = Math.max(phase.peakCoreRssBytes, value);
    }
  }

  #recordNative(combined, peakWorker, workers) {
    for (const value of [this.#global, this.#phase === null ? null : this.#phases.get(this.#phase)]) {
      if (value === null || value === undefined) continue;
      value.peakNativeCombinedRssBytes = Math.max(value.peakNativeCombinedRssBytes, combined);
      value.peakNativeWorkerRssBytes = Math.max(value.peakNativeWorkerRssBytes, peakWorker);
      value.peakNativeWorkers = Math.max(value.peakNativeWorkers, workers);
    }
  }
}

function emptyRss() {
  return { peakCoreRssBytes: 0, peakNativeCombinedRssBytes: 0,
    peakNativeWorkerRssBytes: 0, peakNativeWorkers: 0 };
}

function selectSourceUnit(sessionValue, logicalPath) {
  const matches = sessionValue.sourceUnits().filter(item => item.logicalPath === logicalPath);
  if (matches.length !== 1) throw new Error(`Representative path matched ${matches.length} source units: ${logicalPath}`);
  return matches[0];
}

function selectFunction(unit, requestedName) {
  const functions = [...unit.classes.flatMap(item => [item.constructor, ...item.methods]),
    ...unit.functions, ...unit.internalFunctions];
  const candidates = requestedName === undefined ? functions.filter(item => item.hasBody) :
    functions.filter(item => item.displayName === requestedName && item.hasBody);
  if (candidates.length === 0) throw new Error(`No body-bearing function found${requestedName === undefined ? "" : `: ${requestedName}`}`);
  const selected = candidates[0];
  return { entityKey: selected.entityKey, displayName: selected.displayName,
    instructionCount: selected.instructionCount };
}

async function directoryByteSize(root) {
  let total = 0; const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop();
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = resolve(current, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile()) total += (await lstat(path)).size;
    }
  }
  return total;
}

async function hashText(value) {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

async function refuseExistingProject(path) {
  if (await exists(path)) throw new Error(`Release-gate project already exists; choose a fresh path: ${path}`);
}

async function preparedTiming(projectRoot) {
  const runRoot = resolve(projectRoot, "runs");
  const runs = [];
  for (const name of await readdir(runRoot)) {
    if (!name.endsWith(".json")) continue;
    const value = JSON.parse(await readFile(resolve(runRoot, name), "utf8"));
    if (value.kind === "lightweight-baseline-v1" && value.status === "completed") runs.push(value);
  }
  runs.sort((left, right) => String(right.completedAt).localeCompare(String(left.completedAt)));
  const run = runs[0];
  if (run === undefined) throw new Error("Prepared project has no completed lightweight baseline run");
  const context = JSON.parse(await readFile(resolve(projectRoot, ".arkreverse/headless-context.json"), "utf8"));
  const startedAt = Date.parse(run.createdAt); const readyAt = Date.parse(context.createdAt);
  const completedAt = Date.parse(run.completedAt ?? run.updatedAt);
  if (![startedAt, readyAt, completedAt].every(Number.isFinite) || readyAt < startedAt || completedAt < readyAt) {
    throw new Error("Prepared project timing metadata is invalid");
  }
  return { firstUsableElapsedMs: readyAt - startedAt,
    metrics: { durationMs: completedAt - startedAt, peakCoreRssBytes: null,
      peakNativeCombinedRssBytes: null, peakNativeWorkerRssBytes: null, peakNativeWorkers: null,
      rssStatus: "unavailable-from-persisted-run" },
    artifacts: context.artifacts.map(item => ({ abcArtifactId: item.abcArtifactId,
      catalogArtifactId: item.catalogArtifactId,
      recoveryContextArtifactId: item.recoveryContextArtifactId,
      baselineKey: item.cacheIdentity?.baselineKey })), directoryReadyBeforeIndex: true };
}

async function exists(path) {
  try { await access(path); return true; } catch (error) {
    if (error?.code === "ENOENT") return false; throw error;
  }
}

function rounded(value) { return Math.max(0, Math.round(value)); }

async function atomicWrite(path, value) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.partial`;
  try {
    const file = await open(temporary, "wx", 0o600);
    try { await file.writeFile(value); await file.sync(); } finally { await file.close(); }
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

function parseArguments(args) {
  let input; let projectPath; let label; let representative; let functionName; let search;
  let worker = resolve("build/dev/native/arkr-raw-inspect"); let exportDirectory; let output; let concurrency = 4;
  let prepared = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--project") projectPath = args[++index];
    else if (argument === "--label") label = args[++index];
    else if (argument === "--representative") representative = args[++index];
    else if (argument === "--function") functionName = args[++index];
    else if (argument === "--search") search = args[++index];
    else if (argument === "--worker") worker = args[++index];
    else if (argument === "--export") exportDirectory = args[++index];
    else if (argument === "--output") output = args[++index];
    else if (argument === "--prepared") prepared = true;
    else if (argument === "--concurrency") concurrency = Number(args[++index]);
    else if (argument?.startsWith("-")) throw new Error(`Unknown option: ${argument}`);
    else if (input === undefined) input = argument;
    else throw new Error(`Unexpected argument: ${argument}`);
  }
  if (input === undefined || projectPath === undefined || representative === undefined ||
      !Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 16) {
    throw new Error("usage: node scripts/benchmark-headless-release-gate.mjs <input.hap> " +
      "--project <fresh.arkr> --representative <logical-path> [--label name] [--function name] " +
      "[--search text] [--worker path] [--export directory] [--concurrency 1..16] [--output report.json] " +
      "[--prepared]");
  }
  const resolvedInput = resolve(input); const resolvedProject = resolve(projectPath);
  return { input: resolvedInput, project: resolvedProject, label: label ?? basename(input), representative, prepared,
    functionName, search, worker: resolve(worker), concurrency,
    ...(exportDirectory === undefined ? {} : { exportDirectory: resolve(exportDirectory) }),
    ...(output === undefined ? {} : { output: resolve(output) }) };
}

await main();
