#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL, fileURLToPath } from "node:url";
import { buildArkHarness, parseArkTrace, runApiCases, runHostCases } from "../packages/corpus/dist/src/index.js";
import { canonicalHash } from "../packages/sir/dist/src/index.js";

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifestDirectory = resolve(workspace, "fixtures/corpus");
const recipe = JSON.parse(await readFile(resolve(manifestDirectory,
  "recipes/es2abc-merge-esm-beta3-v1.json"), "utf8"));
const compiler = await controlledPath(recipe.executable);
const outputRoot = resolve(workspace,
  `artifacts/toolchains/${recipe.profileId}/src/out/mac_arm64.release`);
const runtime = await controlledPath(relative(workspace, resolve(outputRoot, "arkcompiler/ets_runtime/ark_js_vm")));
const icu = await controlledPath(`artifacts/toolchains/${recipe.profileId}/src/third_party/icu/ohos_icu4j/data`);
const runtimeLibraries = ["arkcompiler/ets_runtime", "third_party/icu", "thirdparty/zlib", "thirdparty/libuv",
  "thirdparty/bounds_checking_function"].map((path) => resolve(outputRoot, path));
const names = (await readdir(manifestDirectory)).filter((name) => /^\d{2}-[a-z0-9-]+\.json$/.test(name)).sort();
if (names.length !== 12) throw new Error(`Expected exactly 12 controlled fixtures, found ${names.length}.`);

const temp = await mkdtemp(resolve(tmpdir(), "arkreverse-corpus-oracle-"));
const results = [];
try {
  for (const name of names) {
    const manifestPath = resolve(manifestDirectory, name);
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    const expectedRecord = JSON.parse(await readFile(resolveContained(workspace, manifest.expectedTrace), "utf8"));
    validateExpectedTrace(expectedRecord, manifest);
    const expected = expectedRecord.cases;
    const fixtureDirectory = resolve(temp, manifest.fixtureId);
    await mkdir(fixtureDirectory, { recursive: true, mode: 0o700 });
    const sources = Array.isArray(manifest.sources) ? manifest.sources : [{ path: manifest.source,
      recordName: manifest.fixtureId, pinnedAbc: manifest.pinnedAbc, entry: true }];
    const sourceTexts = new Map();
    for (const source of sources) {
      const sourcePath = await controlledPath(source.path);
      const text = await readFile(sourcePath, "utf8"); sourceTexts.set(source.recordName, text);
      const rebuilt = resolve(fixtureDirectory, `${safeName(source.recordName)}-rebuilt.abc`);
      compile(sourcePath, source.recordName, rebuilt, fixtureDirectory);
      const pinned = await readFile(resolveContained(workspace, source.pinnedAbc));
      const rebuiltBytes = await readFile(rebuilt);
      if (sha256(pinned) !== sha256(rebuiltBytes)) {
        throw new Error(`${manifest.fixtureId}/${source.recordName} did not rebuild byte-for-byte.`);
      }
      await cp(resolveContained(workspace, source.pinnedAbc), resolve(fixtureDirectory,
        `${safeName(source.recordName)}.abc`));
    }

    let nodeTraces;
    if (Array.isArray(manifest.sources)) {
      const entry = manifest.sources.find((item) => item.entry === true);
      const url = pathToFileURL(resolveContained(workspace, entry.path));
      url.searchParams.set("verify", expectedRecord.traceId);
      nodeTraces = runApiCases(await import(url.href), manifest.cases);
    } else {
      nodeTraces = runHostCases(sourceTexts.get(manifest.fixtureId), manifest.originalExports, manifest.cases);
    }
    requireTraceMatch(manifest.fixtureId, "Node", expected, nodeTraces);

    let harnessPrefix; let arkExports = manifest.originalExports;
    if (Array.isArray(manifest.sources)) {
      const entry = manifest.sources.find((item) => item.entry === true);
      harnessPrefix = `import * as __fixtureModule from ${JSON.stringify(`./${entry.recordName}.js`)};\n`;
      arkExports = "__fixtureModule";
    } else {
      harnessPrefix = sourceTexts.get(manifest.fixtureId);
    }
    const harnessSource = buildArkHarness(harnessPrefix, arkExports, manifest.cases);
    const harnessPath = resolve(fixtureDirectory, "oracle-harness.js");
    const harnessAbc = resolve(fixtureDirectory, "oracle-harness.abc");
    await writeFile(harnessPath, harnessSource, "utf8");
    compile(harnessPath, "oracle-harness", harnessAbc, fixtureDirectory);
    const arkResult = spawnSync(runtime, ["--merge-abc=true", "--asm-interpreter=true", "--entry-point=oracle-harness",
      `--icu-data-path=${icu}`, harnessAbc], {
      cwd: fixtureDirectory,
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, DYLD_LIBRARY_PATH: runtimeLibraries.join(":"), LANG: "C" },
    });
    if (arkResult.error !== undefined || arkResult.status !== 0) throw new Error(
      `${manifest.fixtureId} Ark oracle failed: ${arkResult.error?.message ?? (arkResult.stderr || arkResult.stdout).trim()}`);
    const arkTraces = parseArkTrace(arkResult.stdout);
    requireTraceMatch(manifest.fixtureId, "Ark", expected, arkTraces);
    results.push({ fixtureId: manifest.fixtureId, category: manifest.category,
      requiredCapabilities: manifest.requiredCapabilities, expectedRecovery: manifest.expectedRecovery,
      traceId: expectedRecord.traceId, cases: expected.length,
      sourceModules: sources.length, node: "passed", ark: "passed", rebuild: "byte-identical" });
    process.stdout.write(`${manifest.fixtureId}: source rebuild + Node oracle + Ark oracle passed\n`);
  }
} finally {
  await rm(temp, { recursive: true, force: true });
}

const unsigned = { schemaVersion: 1, kind: "controlled-corpus-oracle-verdict",
  canonicalization: "canonical-json-v1", profileId: recipe.profileId,
  verdict: "passed", fixtureCount: results.length, results };
const report = { ...unsigned, reportId: canonicalHash(unsigned) };
const reportPath = resolve(workspace, "artifacts/fixtures/corpus/oracle-verdict.json");
await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
process.stdout.write(`verified ${results.length} fixtures: ${report.reportId}\n`);

function compile(sourcePath, recordName, outputPath, directory) {
  const mergePath = resolve(directory, `${safeName(recordName)}.merge.txt`);
  const line = `${sourcePath};${recordName};esm;${basename(sourcePath)};entry;false;js\n`;
  writeFileSync(mergePath, line, "utf8");
  const result = spawnSync(compiler, ["--module", "--merge-abc", "--target-api-sub-version=beta3",
    `--output=${outputPath}`, `@${mergePath}`], {
    cwd: workspace, encoding: "utf8", timeout: 30_000, maxBuffer: 4 * 1024 * 1024,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "C" },
  });
  if (result.error !== undefined || result.status !== 0) throw new Error(
    `es2abc failed for ${recordName}: ${result.error?.message ?? (result.stderr || result.stdout).trim()}`);
}

function validateExpectedTrace(record, manifest) {
  const { traceId, ...unsigned } = record;
  if (record.schemaVersion !== 1 || record.kind !== "corpus-expected-trace" ||
      record.fixtureId !== manifest.fixtureId || record.profileId !== manifest.profileId ||
      !Array.isArray(record.cases) || traceId !== canonicalHash(unsigned)) {
    throw new Error(`Invalid expected trace for ${manifest.fixtureId}.`);
  }
}

function requireTraceMatch(fixtureId, runtimeName, expected, actual) {
  if (canonicalHash(expected) !== canonicalHash(actual)) {
    throw new Error(`${fixtureId} ${runtimeName} trace differs from the reviewed expected trace.`);
  }
}

async function controlledPath(path) {
  const candidate = await realpath(resolveContained(workspace, path));
  resolveContained(workspace, relative(workspace, candidate));
  return candidate;
}
function resolveContained(root, path) {
  const candidate = resolve(root, path); const rel = relative(root, candidate);
  if (rel === ".." || rel.startsWith(`..${sep}`)) throw new Error(`Corpus path escapes workspace: ${path}`);
  return candidate;
}
function safeName(value) { return String(value).replace(/[^A-Za-z0-9_.-]/g, "_"); }
function sha256(value) { return `sha256:${createHash("sha256").update(value).digest("hex")}`; }
