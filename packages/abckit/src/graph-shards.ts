import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { validateAbcAnalysis } from "./analyze.js";
import { sha256File } from "./file-digest.js";
import type { AbcAnalysis, AbcFunction } from "./model.js";
import { canonicalJson } from "./raw-snapshot.js";
import type { RawShardSetManifestV1 } from "./raw-shards.js";
import {
  nativeExecutableName,
  nativeSubprocessEnv,
  resolveNativeExecutablePath,
  resolveNativeInvocation,
  resolveRuntimeRoot,
} from "./runtime-root.js";

const execFileAsync = promisify(execFile);
const workspace = resolveRuntimeRoot(import.meta.url);
const defaultGraphWorker = resolve(workspace, nativeExecutableName("build/dev/native/arkr-abckit-inspect"));
const toolchainManifestPath = resolve(workspace, "toolchains/manifest.lock.xml");

async function fileExists(path: string): Promise<boolean> {
  try { await lstat(path); return true; } catch { return false; }
}

export interface GraphShardWorkerOptions {
  readonly workerPath?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /** Reuse an existing native-manifest.json after a worker exited during final cleanup. */
  readonly reuseExisting?: boolean;
}

export interface GraphFunctionShardDescriptor {
  readonly functionGraphKey: string;
  readonly rawFunctionEntityKey: string | null;
  readonly bindingStatus: "bound" | "ambiguous" | "unbound";
  readonly path: string;
  readonly byteSize: string;
  readonly sha256: string;
  readonly moduleName: string;
  readonly name: string;
  readonly backendRawName: string;
  readonly role: string;
  readonly scope: string;
  readonly graphStatus: "decoded" | "partial" | "failed";
  readonly blocks: number;
  readonly edges: number;
  readonly nodes: number;
}

export interface GraphShardSetManifestV1 {
  readonly schemaVersion: 1;
  readonly kind: "graph-snapshot-shard-set";
  readonly canonicalization: "canonical-json-v1";
  readonly snapshotId: string;
  readonly artifact: RawShardSetManifestV1["artifact"];
  readonly rawSnapshotId: string;
  readonly producer: { readonly profileId: string; readonly graphWorkerBuildId: string;
    readonly manifestHash: string; readonly abckitApiVersion: 0 };
  readonly status: { readonly execution: "completed"; readonly result: "complete" | "partial" | "failed" };
  readonly storage: { readonly root: "."; readonly nativeManifest: "native-manifest.json" };
  readonly functions: readonly GraphFunctionShardDescriptor[];
  readonly diagnostics: readonly { readonly code: string; readonly context: string;
    readonly status: number; readonly message: string }[];
  readonly coverage: { readonly enumeratedFunctions: number; readonly decodedFunctions: number;
    readonly partialFunctions: number; readonly failedFunctions: number; readonly boundFunctions: number;
    readonly ambiguousFunctions: number; readonly unboundFunctions: number;
    readonly blocks: number; readonly edges: number; readonly nodes: number; readonly structurallyValid: boolean };
}

export async function analyzeGraphAbcShardSet(inputPath: string, outputDirectory: string,
  raw: RawShardSetManifestV1, options: GraphShardWorkerOptions = {}): Promise<GraphShardSetManifestV1> {
  const input = await realpath(resolve(inputPath)); const output = resolve(outputDirectory);
  if (!options.reuseExisting) await prepareEmptyDirectory(output);
  const artifactId = await sha256File(input);
  if (raw.artifact.artifactId !== artifactId) throw new Error("Raw shard set belongs to another ABC artifact");
  const worker = resolveNativeExecutablePath(options.workerPath ?? process.env.ARKREVERSE_ABCKIT_INSPECTOR ?? defaultGraphWorker);
  let stdout: string;
  if (options.reuseExisting) {
    stdout = JSON.stringify({ schemaVersion: 1, kind: "graph-shard-set-result", functionShards: 0 });
  } else {
    try {
      const invocation = resolveNativeInvocation(worker, ["--sharded", input, output]);
      ({ stdout } = await execFileAsync(invocation.file, invocation.args, {
        encoding: "utf8", timeout: options.timeoutMs ?? 60 * 60_000, maxBuffer: 1024 * 1024,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        env: nativeSubprocessEnv(),
      }));
    } catch (error) {
      if (options.signal?.aborted) throw error;
      const nativeManifest = resolveContained(output, "native-manifest.json");
      if (!(await fileExists(nativeManifest)) || !error || typeof error !== "object" || !("stdout" in error)) throw error;
      stdout = String((error as { stdout: unknown }).stdout);
    }
  }
  const result = parseRecord(stdout, "graph shard worker result");
  if (result.kind !== "graph-shard-set-result" || result.schemaVersion !== 1) {
    throw new Error("Graph shard worker response does not match graph-shard-set-result version 1");
  }
  const nativeBytes = await readRegularFile(resolveContained(output, "native-manifest.json"));
  const native = parseRecord(nativeBytes.toString("utf8"), "native graph shard manifest");
  if (native.kind !== "graph-shard-set-native" || native.schemaVersion !== 1 ||
      !Array.isArray(native.functionShards) || !Array.isArray(native.modules) || !Array.isArray(native.diagnostics)) {
    throw new Error("Native graph shard manifest is invalid");
  }
  if (!Array.isArray(native.fileVersion) || native.fileVersion.join(".") !== raw.artifact.abcVersion.join(".")) {
    throw new Error("Native graph shard version differs from the raw shard set");
  }
  const moduleTargets = new Map(native.modules.map((item) => {
    const value = record(item, "module descriptor"); return [text(value.name, "module name"), {
      target: moduleTarget(value.target), targetId: integer(value.targetId, "module target ID"),
      external: Boolean(value.external) }] as const;
  }));
  const rawClassNames = new Map(raw.classes.map((item) => [item.entityId, item.name]));
  const rawCandidates = new Map<string, RawShardSetManifestV1["functions"][number][]>();
  for (const fn of raw.functions) {
    const key = `${moduleDisplayName(rawClassNames.get(fn.classEntityId) ?? "")}.${fn.name}`;
    const values = rawCandidates.get(key); if (values === undefined) rawCandidates.set(key, [fn]); else values.push(fn);
  }
  const sourceDescriptors = native.functionShards.map((item, ordinal) => ({ ordinal,
    value: record(item, "native graph function descriptor") }));
  const functions: GraphFunctionShardDescriptor[] = [];
  for (let start = 0; start < sourceDescriptors.length; start += 32) {
    const values = await Promise.all(sourceDescriptors.slice(start, start + 32).map(async ({ ordinal, value }) => {
      const shardPath = graphShardPath(ordinal);
      if (value.path !== shardPath) throw new Error(`Graph shard ${ordinal} has a non-canonical path`);
      const bytes = await readRegularFile(resolveContained(output, shardPath));
      const fn = parseRecord(bytes.toString("utf8"), `graph shard ${ordinal}`) as unknown as AbcFunction;
      const moduleName = text(value.moduleName, "graph module name"); const target = moduleTargets.get(moduleName);
      if (target === undefined) throw new Error(`Graph shard ${ordinal} refers to an unknown module`);
      const analysis: AbcAnalysis = { schemaVersion: 1, apiVersion: 0, filePath: input,
        fileVersion: [...raw.artifact.abcVersion], diagnostics: [], modules: [{ name: moduleName,
          target: target.target, targetId: target.targetId, external: target.external, classes: [], functions: [fn] }] };
      const errors = validateAbcAnalysis(analysis); if (errors.length > 0) {
        throw new Error(`Graph shard ${ordinal} failed structural validation: ${errors.join("; ")}`);
      }
      const candidates = fn.backendRawName.length === 0 ? [] : rawCandidates.get(fn.backendRawName) ?? [];
      const bindingStatus = candidates.length === 1 ? "bound" as const : candidates.length > 1 ? "ambiguous" as const : "unbound" as const;
      const rawFunctionEntityKey = bindingStatus === "bound" ? candidates[0]!.entityKey : null;
      const functionGraphKey = rawFunctionEntityKey ?? `graph-function:${hashCanonical({ artifactId, moduleName,
        scope: fn.scope, name: fn.name, role: fn.role, ordinal })}`;
      return { functionGraphKey, rawFunctionEntityKey, bindingStatus, path: shardPath,
        byteSize: bytes.length.toString(), sha256: hashBytes(bytes), moduleName, name: fn.name,
        backendRawName: fn.backendRawName, role: fn.role, scope: fn.scope, graphStatus: fn.graphStatus,
        blocks: fn.basicBlocks.length, edges: fn.edges.length,
        nodes: fn.basicBlocks.reduce((count, block) => count + block.instructions.length, 0) };
    }));
    functions.push(...values);
  }
  functions.sort((a, b) => compareText(a.functionGraphKey, b.functionGraphKey));
  if (new Set(functions.map((item) => item.functionGraphKey)).size !== functions.length) {
    throw new Error("Graph shard function keys are not globally unique");
  }
  const diagnostics = native.diagnostics.map((item) => {
    const value = record(item, "graph diagnostic"); return { code: text(value.code, "diagnostic code"),
      context: text(value.context, "diagnostic context"), status: signedInteger(value.status, "diagnostic status"),
      message: text(value.message, "diagnostic message") };
  });
  const coverage = { enumeratedFunctions: functions.length,
    decodedFunctions: functions.filter((item) => item.graphStatus === "decoded").length,
    partialFunctions: functions.filter((item) => item.graphStatus === "partial").length,
    failedFunctions: functions.filter((item) => item.graphStatus === "failed").length,
    boundFunctions: functions.filter((item) => item.bindingStatus === "bound").length,
    ambiguousFunctions: functions.filter((item) => item.bindingStatus === "ambiguous").length,
    unboundFunctions: functions.filter((item) => item.bindingStatus === "unbound").length,
    blocks: functions.reduce((count, item) => count + item.blocks, 0),
    edges: functions.reduce((count, item) => count + item.edges, 0),
    nodes: functions.reduce((count, item) => count + item.nodes, 0), structurallyValid: true };
  const runtimeLibrary = resolve(dirname(worker), "..", "lib", "libabckit.so");
  const [workerBuildId, runtimeBuildId, manifestHash] = await Promise.all([
    sha256File(worker), sha256OptionalFile(runtimeLibrary), sha256File(toolchainManifestPath),
  ]);
  const graphWorkerBuildId = hashCanonical({ executable: workerBuildId,
    runtimeLibrary: runtimeBuildId });
  const resultStatus = coverage.failedFunctions === coverage.enumeratedFunctions && coverage.enumeratedFunctions > 0
    ? "failed" as const : coverage.partialFunctions === 0 && coverage.failedFunctions === 0 &&
      coverage.boundFunctions === coverage.enumeratedFunctions && diagnostics.length === 0 ? "complete" as const : "partial" as const;
  const unsigned = { schemaVersion: 1 as const, kind: "graph-snapshot-shard-set" as const,
    canonicalization: "canonical-json-v1" as const, artifact: raw.artifact, rawSnapshotId: raw.snapshotId,
    producer: { profileId: raw.producer.profileId, graphWorkerBuildId,
      manifestHash, abckitApiVersion: 0 as const },
    status: { execution: "completed" as const, result: resultStatus },
    storage: { root: "." as const, nativeManifest: "native-manifest.json" as const },
    functions, diagnostics, coverage };
  const manifest: GraphShardSetManifestV1 = { ...unsigned, snapshotId: hashCanonical(unsigned) };
  await writeFile(resolve(output, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return manifest;
}

async function prepareEmptyDirectory(path: string): Promise<void> {
  try { const info = await lstat(path); if (!info.isDirectory()) throw new Error(`Shard output is not a directory: ${path}`);
    if ((await readdir(path)).length > 0) throw new Error(`Shard output directory is not empty: ${path}`);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await mkdir(path, { recursive: true, mode: 0o700 }); }
}
async function readRegularFile(path: string): Promise<Buffer> { const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(`Not a regular graph shard: ${path}`); return readFile(path); }
async function sha256OptionalFile(path: string): Promise<string | null> { try { return await sha256File(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; } }
function resolveContained(root: string, path: string): string { const result = resolve(root, path); const rel = relative(root, result);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`)) throw new Error(`Graph shard escapes output root: ${path}`); return result; }
function graphShardPath(ordinal: number): string { return `functions/${Math.floor(ordinal / 1000).toString().padStart(3, "0")}/${ordinal.toString().padStart(9, "0")}.json`; }
function parseRecord(value: string, context: string): Record<string, unknown> { let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { throw new Error(`${context} is not valid JSON`); } return record(parsed, context); }
function record(value: unknown, context: string): Record<string, unknown> { if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${context} is not an object`); return value as Record<string, unknown>; }
function text(value: unknown, context: string): string { if (typeof value !== "string") throw new Error(`${context} is not text`); return value; }
function integer(value: unknown, context: string): number { if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error(`${context} is not a non-negative integer`); return value as number; }
function signedInteger(value: unknown, context: string): number { if (!Number.isSafeInteger(value)) throw new Error(`${context} is not an integer`); return value as number; }
function moduleTarget(value: unknown): AbcAnalysis["modules"][number]["target"] {
  const target = text(value, "module target");
  if (!["unknown", "arkts-v1", "arkts-v2", "ts", "js", "native"].includes(target)) {
    throw new Error(`Unknown module target ${target}`);
  }
  return target as AbcAnalysis["modules"][number]["target"];
}
function moduleDisplayName(recordName: string): string {
  return recordName.startsWith("L") && recordName.endsWith(";") ? recordName.slice(1, -1) : recordName;
}
function compareText(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }
function hashBytes(value: Uint8Array): string { return `sha256:${createHash("sha256").update(value).digest("hex")}`; }
function hashCanonical(value: unknown): string { return hashBytes(Buffer.from(canonicalJson(value))); }
