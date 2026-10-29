import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdtemp, readFile, realpath, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import {
  analyzeRawAbcSnapshot,
  buildBytecodeCfg,
  decodeModifiedUtf8Base64,
  loadBytecodeSemanticsCatalogForVersion,
  type RawSnapshotV1,
} from "@arkreverse/abckit";
import { printJavaScriptApplication, type JavaScriptApplicationSourceV1 } from "@arkreverse/printer";
import { buildRecoveryContextV1, type FunctionDefinitionSiteInputV1, type FunctionEnvironmentEventInputV1,
  type LiteralArrayInputV1,
  type RecoveryFunctionInputV1 } from "@arkreverse/recover";
import { analyzeSir, buildSir, buildSirAst, canonicalHash, importRawCfgFunction, lowerSir, scheduleSir,
  structureSir, type SirProgramV1 } from "@arkreverse/sir";
import { buildArkHarness, parseArkTrace } from "./ark-harness.js";
import type { CaseTrace, CorpusCase } from "./model.js";
import { runHostCases } from "./trace.js";

export interface ControlledCorpusFixtureResultV1 {
  readonly fixtureId: string;
  readonly category: string;
  readonly requiredCapabilities: readonly string[];
  readonly expectedRecovery: "verified" | "known-gap";
  readonly expectedFailureStage: ControlledCorpusFixtureResultV1["failureStage"];
  readonly actualRecovery: "passed" | "failed" | "not_run";
  readonly expectationMatched: boolean;
  readonly sourceOracle: "passed";
  readonly recoveredFunctions: number;
  readonly discoveredFunctions: number;
  readonly failureStage: "decompile" | "target_compile" | "node_trace" | "ark_trace" | "multi_abc_context" | null;
  readonly message: string;
}

export interface ControlledCorpusSuiteReportV1 {
  readonly schemaVersion: 1;
  readonly kind: "controlled-corpus-suite";
  readonly canonicalization: "canonical-json-v1";
  readonly reportId: string;
  readonly profileId: string;
  readonly verdict: "passed" | "failed";
  readonly fixtureCount: number;
  readonly verifiedCount: number;
  readonly knownGapCount: number;
  readonly results: readonly ControlledCorpusFixtureResultV1[];
}

interface ControlledManifest {
  readonly fixtureId: string;
  readonly category: string;
  readonly profileId: string;
  readonly source: string;
  readonly pinnedAbc: string;
  readonly expectedTrace: string;
  readonly expectedRecovery: "verified" | "known-gap";
  readonly expectedFailureStage?: ControlledCorpusFixtureResultV1["failureStage"];
  readonly requiredCapabilities: readonly string[];
  readonly exports: readonly string[];
  readonly originalExports: string;
  readonly cases: readonly CorpusCase[];
  readonly sources?: readonly unknown[];
}

class CorpusRecoveryError extends Error {
  constructor(messageText: string, readonly recoveredFunctions: number, readonly discoveredFunctions: number) {
    super(messageText);
  }
}

export async function runControlledCorpusSuite(workspaceRoot: string): Promise<ControlledCorpusSuiteReportV1> {
  const root = await realpath(workspaceRoot);
  const directory = resolve(root, "fixtures/corpus");
  const names = (await readdir(directory)).filter((name) => /^\d{2}-[a-z0-9-]+\.json$/.test(name)).sort();
  if (names.length !== 12) throw new Error(`Expected exactly 12 controlled fixtures, found ${names.length}.`);
  const results: ControlledCorpusFixtureResultV1[] = [];
  for (const name of names) {
    const manifest = JSON.parse(await readFile(resolve(directory, name), "utf8")) as ControlledManifest;
    validateManifest(manifest, name.slice(0, -5));
    results.push(await runRawFixture(root, manifest));
  }
  const unsigned = { schemaVersion: 1 as const, kind: "controlled-corpus-suite" as const,
    canonicalization: "canonical-json-v1" as const, profileId: "openharmony-7.0-release-p0",
    verdict: results.every((item) => item.expectationMatched) ? "passed" as const : "failed" as const,
    fixtureCount: results.length, verifiedCount: results.filter((item) => item.expectedRecovery === "verified").length,
    knownGapCount: results.filter((item) => item.expectedRecovery === "known-gap").length, results };
  return { ...unsigned, reportId: canonicalHash(unsigned) };
}

async function runRawFixture(root: string, manifest: ControlledManifest): Promise<ControlledCorpusFixtureResultV1> {
  if (manifest.sources !== undefined) return result(manifest, "not_run", 0, 0, "multi_abc_context",
    "The current corpus recovery runner does not yet assemble a shared project context across dependency ABC files.");
  const expectedRecord = JSON.parse(await readFile(controlled(root, manifest.expectedTrace), "utf8")) as {
    readonly fixtureId: string; readonly traceId: string; readonly cases: readonly CaseTrace[] };
  const expected = expectedRecord.cases;
  if (expectedRecord.fixtureId !== manifest.fixtureId || !Array.isArray(expected)) {
    throw new Error(`Invalid expected trace for ${manifest.fixtureId}.`);
  }
  const sourcePath = controlled(root, manifest.source);
  const abcPath = controlled(root, manifest.pinnedAbc);
  const source = await readFile(sourcePath, "utf8");
  const temp = await mkdtemp(join(tmpdir(), "arkreverse-raw-corpus-"));
  let printed: JavaScriptApplicationSourceV1 | null = null;
  let discoveredFunctions = 0;
  try {
    let recoveredSource: string;
    try {
      const recovered = await recoverApplication(abcPath, manifest.exports);
      printed = recovered.printed; recoveredSource = recovered.source;
      discoveredFunctions = recovered.discoveredFunctions;
    } catch (error) {
      return result(manifest, "failed", error instanceof CorpusRecoveryError ? error.recoveredFunctions : 0,
        error instanceof CorpusRecoveryError ? error.discoveredFunctions : discoveredFunctions,
        "decompile", message(error));
    }
    const recoveredFunctions = printed.functions.filter((item) => item.status === "emitted").length;
    const compiler = controlled(root,
      `artifacts/toolchains/${manifest.profileId}/src/out/mac_arm64.release/arkcompiler/ets_frontend/es2abc`);
    const outputRoot = controlled(root, `artifacts/toolchains/${manifest.profileId}/src/out/mac_arm64.release`);
    const runtime = controlled(outputRoot, "arkcompiler/ets_runtime/ark_js_vm");
    const icu = controlled(root, `artifacts/toolchains/${manifest.profileId}/src/third_party/icu/ohos_icu4j/data`);
    const recoveredPath = join(temp, "recovered.js"); const recoveredAbc = join(temp, "recovered.abc");
    await writeFile(recoveredPath, recoveredSource, "utf8");
    try { compile(compiler, recoveredPath, recoveredAbc, "recovered", temp); }
    catch (error) { return result(manifest, "failed", recoveredFunctions, discoveredFunctions,
      "target_compile", message(error)); }

    let originalNode: readonly CaseTrace[]; let recoveredNode: readonly CaseTrace[];
    try {
      originalNode = runHostCases(source, manifest.originalExports, manifest.cases);
      recoveredNode = runHostCases(recoveredSource, "__ark_corpusApi", manifest.cases);
    } catch (error) {
      return result(manifest, "failed", recoveredFunctions, discoveredFunctions, "node_trace", message(error));
    }
    if (!sameTrace(expected, originalNode)) throw new Error(`${manifest.fixtureId} original Node oracle drifted.`);
    if (!sameTrace(expected, recoveredNode)) return result(manifest, "failed", recoveredFunctions, discoveredFunctions,
      "node_trace", "Recovered Node trace differs from the reviewed oracle.");

    const libraries = ["arkcompiler/ets_runtime", "third_party/icu", "thirdparty/zlib", "thirdparty/libuv",
      "thirdparty/bounds_checking_function"].map((path) => controlled(outputRoot, path));
    const originalArk = runArk(compiler, runtime, icu, libraries, temp, "original",
      buildArkHarness(source, manifest.originalExports, manifest.cases));
    const recoveredArk = runArk(compiler, runtime, icu, libraries, temp, "recovered-ark",
      buildArkHarness(recoveredSource, "__ark_corpusApi", manifest.cases));
    if (!sameTrace(expected, originalArk)) throw new Error(`${manifest.fixtureId} original Ark oracle drifted.`);
    if (!sameTrace(expected, recoveredArk)) return result(manifest, "failed", recoveredFunctions, discoveredFunctions,
      "ark_trace", "Recovered Ark trace differs from the reviewed oracle.");
    return result(manifest, "passed", recoveredFunctions, discoveredFunctions, null,
      "Recovered JavaScript matched the reviewed trace in Node and Ark runtimes.");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

async function recoverApplication(abcPath: string, exportNames: readonly string[]): Promise<{
  readonly printed: JavaScriptApplicationSourceV1; readonly source: string; readonly discoveredFunctions: number }> {
  const raw = await analyzeRawAbcSnapshot(abcPath);
  const version = raw.artifact.abcVersion.join(".");
  const catalog = await loadBytecodeSemanticsCatalogForVersion(version);
  if (catalog === undefined) throw new Error(`No semantics catalog for ABC ${version}.`);
  const classByKey = new Map(raw.classes.map((item) => [item.entityKey, item] as const));
  const stringsByEntityId = new Map(raw.strings.map((item) => [item.entityId,
    item.entityKey === undefined ? { displayText: item.displayText } :
      { entityKey: item.entityKey, displayText: item.displayText }] as const));
  const functionNamesByEntityId = new Map(raw.functions.map((item) => [item.entityId, item.name] as const));
  const classNamesByEntityId = new Map(raw.classes.map((item) => [item.entityId, item.name] as const));
  const cfgId = canonicalHash({ rawSnapshotId: raw.snapshotId, builder: "controlled-corpus-inline-cfg-v1" });
  const programs: SirProgramV1[] = [];
  for (const fn of raw.functions) {
    const klass = classByKey.get(fn.parentEntityKey);
    if (klass === undefined) throw new Error(`Function ${fn.entityId} has no parent class.`);
    const cfg = buildBytecodeCfg(fn);
    const imported = importRawCfgFunction(fn, cfg, catalog, { artifactId: raw.artifact.artifactId,
      rawSnapshotId: raw.snapshotId, bytecodeCfgSnapshotId: cfgId, profileId: catalog.profileId,
      moduleName: klass.name, role: klass.module && fn.name.includes("#*#") ? "top-level" : "method",
      stringsByEntityId, functionNamesByEntityId, classNamesByEntityId });
    programs.push(lowerSir(buildSir(imported), catalog));
  }
  const context = buildInlineContext(raw, programs);
  const units = programs.filter((program) => program.functions.every((fn) =>
    fn.importStatus === "complete" && fn.semantics === "complete")).map((program) => {
    const facts = analyzeSir(program); const schedule = scheduleSir(program, facts);
    const structure = structureSir(program, facts, schedule);
    return { program, ast: buildSirAst(program, facts, schedule, structure) };
  });
  const printed = printJavaScriptApplication(units, context);
  if (printed.syntax.status !== "valid") throw new Error(`Recovered application is not parseable: ${printed.syntax.diagnostics.join("; ")}`);
  let adapters: string;
  try { adapters = buildExportAdapters(exportNames, printed, context.functions); }
  catch (error) { throw new CorpusRecoveryError(message(error),
    printed.functions.filter((item) => item.status === "emitted").length, raw.functions.length); }
  return { printed, source: `${instrumentClosures(printed.text)}\n${adapters}\n`, discoveredFunctions: raw.functions.length };
}

function buildInlineContext(raw: RawSnapshotV1, programs: readonly SirProgramV1[]) {
  const strings = new Map(raw.strings.map((item) => [item.entityId, item] as const));
  const classBufferKeys = new Set(programs.flatMap((program) => program.functions.flatMap((fn) => fn.operations)
    .filter((operation) => operation.kind === "Definition.Class").flatMap((operation) => operation.payload.values)
    .filter((value) => value.kind === "literal-array").map((value) => value.rawEntityKey)));
  const literalInputs: LiteralArrayInputV1[] = raw.literalArrays.map((entry) => ({ rawEntityKey: entry.entityKey!,
    status: entry.status, classBuffer: classBufferKeys.has(entry.entityKey!), values: entry.values.map((value) => {
      const string = value.reference?.kind === "string" && value.reference.entityId !== null
        ? strings.get(value.reference.entityId) : undefined;
      const decodedString = string === undefined ? undefined :
        decodeModifiedUtf8Base64(string.mutf8BytesBase64, string.utf16Length);
      return { tag: value.tag.name, unsignedValue: value.unsignedValue,
        ...(value.signedValue === undefined ? {} : { signedValue: value.signedValue }),
        ...(value.numberText === undefined ? {} : { numberText: value.numberText }),
        ...(decodedString === undefined ? {} : { stringValue: decodedString }),
        ...(value.reference?.kind === undefined ? {} : { referenceKind: value.reference.kind }),
        ...(value.reference?.entityId === undefined || value.reference.entityId === null ? {} :
          { referenceEntityId: value.reference.entityId }) };
    }) }));
  const functionInputs: RecoveryFunctionInputV1[] = programs.map((program) => program.functions[0]!).map((fn) => ({
    rawEntityKey: fn.rawFunctionEntityKey!, entityId: raw.functions.find((item) =>
      item.entityKey === fn.rawFunctionEntityKey)!.entityId, functionId: fn.functionId, moduleName: fn.moduleName,
    name: fn.name, role: fn.role, target: fn.target, parameterCount: fn.parameterValueIds.length,
    definitionSites: [], lexicalAccesses: fn.operations.flatMap((operation) => {
      const kind = operation.kind === "Binding.LexicalLoad" ? "load" as const :
        operation.kind === "Binding.LexicalStore" ? "store" as const : null;
      return kind === null ? [] : [{ operationId: operation.operationId, kind,
        environmentLevel: immediate(operation, 0), slot: immediate(operation, 1) }];
    }), environmentEvents: fn.operations.flatMap((operation): readonly FunctionEnvironmentEventInputV1[] =>
      operation.kind === "Environment.Push" ? [{ operationId: operation.operationId, blockId: operation.blockId,
        order: operation.order, kind: "push", slotCount: immediate(operation, 0) }] :
      operation.kind === "Environment.Pop" ? [{ operationId: operation.operationId, blockId: operation.blockId,
        order: operation.order, kind: "pop", slotCount: null }] : []) }));
  const byKey = new Map(functionInputs.map((item) => [item.rawEntityKey, item] as const));
  const byEntity = new Map(functionInputs.map((item) => [item.entityId, item.rawEntityKey] as const));
  const additions = new Map<string, FunctionDefinitionSiteInputV1[]>();
  const add = (target: string, site: FunctionDefinitionSiteInputV1): void => {
    if (!byKey.has(target)) return;
    const values = additions.get(target); if (values === undefined) additions.set(target, [site]); else values.push(site);
  };
  for (const program of programs) for (const fn of program.functions) for (const operation of fn.operations) {
    const ownerRawEntityKey = fn.rawFunctionEntityKey;
    if (ownerRawEntityKey === null) continue;
    if (operation.kind === "Definition.Function" || operation.kind === "Definition.Method") {
      const target = operation.payload.values.find((value) => value.kind === "function")?.rawEntityKey;
      if (typeof target === "string") add(target, { ownerRawEntityKey,
        operationId: operation.operationId, kind: operation.kind === "Definition.Function" ? "function" : "method" });
    }
    if (operation.kind === "Definition.Class") {
      const constructor = operation.payload.values.find((value) => value.kind === "function")?.rawEntityKey;
      const bufferKey = operation.payload.values.find((value) => value.kind === "literal-array")?.rawEntityKey;
      if (typeof constructor === "string") add(constructor, { ownerRawEntityKey,
        operationId: operation.operationId, kind: "class-constructor" });
      const buffer = literalInputs.find((item) => item.rawEntityKey === bufferKey);
      for (let index = 1; buffer !== undefined && index < buffer.values.length - 1; index += 3) {
        const value = buffer.values[index]; const target = value?.referenceKind === "method" &&
          value.referenceEntityId !== undefined ? byEntity.get(value.referenceEntityId) : undefined;
        if (target !== undefined) add(target, { ownerRawEntityKey,
          operationId: operation.operationId, kind: "class-method" });
      }
    }
  }
  return buildRecoveryContextV1(raw.artifact.artifactId, literalInputs, functionInputs.map((item) => ({ ...item,
    definitionSites: additions.get(item.rawEntityKey) ?? [] })), []);
}

function buildExportAdapters(exportNames: readonly string[], printed: JavaScriptApplicationSourceV1,
                             functions: readonly RecoveryFunctionInputV1[]): string {
  const summaries = new Map(functions.map((item) => [item.rawEntityKey, item] as const));
  const lines = [
    "for (const __ark_entryKey of Object.keys(__ark_entryFunctions)) {",
    "    Reflect.apply(__ark_entryFunctions[__ark_entryKey], undefined, []);",
    "}",
    "const __ark_corpusApi = Object.create(null);",
  ];
  for (const name of exportNames) {
    const candidates = printed.functions.filter((item) => item.status === "emitted" && item.emittedName !== null &&
      normalizeFunctionName(summaries.get(item.rawFunctionEntityKey ?? "")?.name ?? item.displayName) === name);
    if (candidates.length !== 1) throw new Error(`Expected one emitted function named ${name}; found ${candidates.length}.`);
    const candidate = candidates[0]!; const emitted = candidate.emittedName!;
    const key = candidate.rawFunctionEntityKey!; const local = `__ark_corpusExport_${safeIdentifier(name)}`;
    lines.push(`const ${local} = __ark_corpusClosures[${JSON.stringify(key)}];`,
      `__ark_corpusApi[${JSON.stringify(name)}] = ${local} === undefined ? function (...args) {`,
      `    return Reflect.apply(${emitted}, this, [null, __ark_corpusApi[${JSON.stringify(name)}], new.target, this, ...args]);`,
      `} : ${local}[${local}.length - 1];`);
  }
  return lines.join("\n");
}

function instrumentClosures(source: string): string {
  const declaration = "const __ark_functionBodies = Object.create(null);";
  const returnStatement = "    return closure;";
  if (!source.includes(declaration) || !source.includes(returnStatement)) {
    throw new Error("Recovered application lacks the expected closure runtime for corpus instrumentation.");
  }
  return source.replace(declaration, `${declaration}\nconst __ark_corpusClosures = Object.create(null);`)
    .replace(returnStatement,
      "    (__ark_corpusClosures[key] ??= []).push(closure);\n    return closure;");
}

function normalizeFunctionName(value: string): string { return value.replace(/^#\*#/, "").replace(/^.*\./, ""); }
function safeIdentifier(value: string): string { return value.replace(/[^A-Za-z0-9_$]/g, "_"); }
function immediate(operation: SirProgramV1["functions"][number]["operations"][number], index: number): number {
  const value = operation.immediates[index]?.value;
  if (value === undefined || !/^[0-9]+$/.test(value)) throw new Error(`${operation.kind} lacks immediate ${index}.`);
  return Number(value);
}
function result(manifest: ControlledManifest, actualRecovery: ControlledCorpusFixtureResultV1["actualRecovery"],
                recoveredFunctions: number, discoveredFunctions: number,
                failureStage: ControlledCorpusFixtureResultV1["failureStage"], messageText: string): ControlledCorpusFixtureResultV1 {
  const expectationMatched = manifest.expectedRecovery === "verified" ? actualRecovery === "passed" :
    actualRecovery !== "passed" && failureStage === manifest.expectedFailureStage;
  return { fixtureId: manifest.fixtureId, category: manifest.category,
    requiredCapabilities: manifest.requiredCapabilities, expectedRecovery: manifest.expectedRecovery,
    expectedFailureStage: manifest.expectedFailureStage ?? null,
    actualRecovery, expectationMatched, sourceOracle: "passed", recoveredFunctions, discoveredFunctions,
    failureStage, message: messageText };
}
function compile(compiler: string, source: string, output: string, recordName: string, directory: string): void {
  const merge = join(directory, `${recordName}.merge.txt`);
  writeFileSync(merge, `${source};${recordName};esm;${basename(source)};entry;false;js\n`, "utf8");
  const value = spawnSync(compiler, ["--module", "--merge-abc", "--target-api-sub-version=beta3",
    `--output=${output}`, `@${merge}`], { cwd: directory, encoding: "utf8", timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024 });
  if (value.error !== undefined || value.status !== 0) throw new Error(value.error?.message ??
    `es2abc exited ${value.status}: ${(value.stderr || value.stdout).trim()}`);
}
function runArk(compiler: string, runtime: string, icu: string, libraries: readonly string[], directory: string,
                recordName: string, source: string): readonly CaseTrace[] {
  const sourcePath = join(directory, `${recordName}.js`); const abcPath = join(directory, `${recordName}.abc`);
  writeFileSync(sourcePath, source, "utf8"); compile(compiler, sourcePath, abcPath, recordName, directory);
  const value = spawnSync(runtime, ["--merge-abc=true", "--asm-interpreter=true", `--entry-point=${recordName}`,
    `--icu-data-path=${icu}`, abcPath], { cwd: directory, encoding: "utf8", timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024, env: { ...process.env, DYLD_LIBRARY_PATH: libraries.join(":"), LANG: "C" } });
  if (value.error !== undefined || value.status !== 0) throw new Error(value.error?.message ??
    `ark_js_vm exited ${value.status}: ${(value.stderr || value.stdout).trim()}`);
  return parseArkTrace(value.stdout);
}
function sameTrace(left: readonly CaseTrace[], right: readonly CaseTrace[]): boolean {
  return canonicalHash(left) === canonicalHash(right);
}
function controlled(root: string, path: string, child?: string): string {
  const base = resolve(root, path); const candidate = child === undefined ? base : resolve(base, child);
  const rel = relative(root, candidate);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`)) throw new Error(`Corpus path escapes workspace: ${path}`);
  return candidate;
}
function validateManifest(value: ControlledManifest, fixtureId: string): void {
  const failureStages = ["decompile", "target_compile", "node_trace", "ark_trace", "multi_abc_context"];
  if (value.fixtureId !== fixtureId || !["verified", "known-gap"].includes(value.expectedRecovery) ||
      (value.expectedRecovery === "verified" && value.expectedFailureStage !== undefined) ||
      (value.expectedRecovery === "known-gap" && !failureStages.includes(value.expectedFailureStage ?? "")) ||
      !Array.isArray(value.exports) || value.exports.length === 0) throw new Error(`Invalid suite manifest ${fixtureId}.`);
}
function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
