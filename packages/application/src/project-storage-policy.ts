import { lstat, readdir, rm, statfs } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";

export type ProjectStorageMode = "debug" | "standard" | "source";

export interface ProjectStoragePolicy {
  readonly mode: ProjectStorageMode;
  readonly minimumFreeBytes: number;
  readonly maximumProjectBytes?: number;
}

export interface ProjectStorageCategory {
  readonly name: string;
  readonly byteSize: number;
  readonly pathCount: number;
}

export interface ProjectStorageMeasurement {
  readonly measuredAt: string;
  readonly totalBytes: number;
  readonly availableBytes: number;
  readonly categories: readonly ProjectStorageCategory[];
}

export interface ProjectDiskCheck {
  readonly stage: string;
  readonly currentProjectBytes: number | null;
  readonly availableBytes: number;
  readonly estimatedAdditionalBytes: number;
  readonly minimumFreeBytes: number;
  readonly maximumProjectBytes: number | null;
  readonly allowed: boolean;
  readonly reason: string | null;
}

export interface ProjectCleanupAction {
  readonly category: string;
  readonly relativePath: string;
  readonly byteSize: number;
}

export interface ProjectCleanupResult {
  readonly schemaVersion: 1;
  readonly kind: "project-storage-cleanup";
  readonly mode: ProjectStorageMode;
  readonly execute: boolean;
  readonly allowed: boolean;
  readonly reason: string | null;
  readonly reclaimableBytes: number;
  readonly reclaimedBytes: number;
  readonly actions: readonly ProjectCleanupAction[];
  readonly measuredAt: string;
}

export interface StorageLayoutInput {
  readonly projectRoot: string;
  readonly pipelineId: string;
  readonly occurrenceIds: readonly string[];
  readonly completed: boolean;
}

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

export function defaultProjectStoragePolicy(mode: ProjectStorageMode = "standard"): ProjectStoragePolicy {
  return { mode, minimumFreeBytes: mode === "debug" ? 10 * GIB : 5 * GIB };
}

export function normalizeProjectStoragePolicy(
  value: Partial<ProjectStoragePolicy> | undefined,
  fallbackMode: ProjectStorageMode = "standard",
): ProjectStoragePolicy {
  const defaults = defaultProjectStoragePolicy(value?.mode ?? fallbackMode);
  const minimumFreeBytes = value?.minimumFreeBytes ?? defaults.minimumFreeBytes;
  const maximumProjectBytes = value?.maximumProjectBytes;
  positiveSafeInteger(minimumFreeBytes, "minimumFreeBytes", true);
  if (maximumProjectBytes !== undefined) positiveSafeInteger(maximumProjectBytes, "maximumProjectBytes", false);
  return { mode: defaults.mode, minimumFreeBytes,
    ...(maximumProjectBytes === undefined ? {} : { maximumProjectBytes }) };
}

export async function measureProjectStorage(input: StorageLayoutInput): Promise<ProjectStorageMeasurement> {
  const root = resolve(input.projectRoot);
  const categories: ProjectStorageCategory[] = [];
  const add = async (name: string, path: string) => {
    const target = contained(root, path);
    const measured = await measurePath(target);
    if (measured.pathCount > 0) categories.push({ name, ...measured });
  };
  await add("objects", join(root, "objects"));
  await add("index", join(root, "index.sqlite"));
  await add("mapping-packs", join(root, "mapping-packs"));
  await add("project-metadata", join(root, "project.json"));
  await add("project-state", join(root, "state.json"));
  const analysisRoot = join(root, "analyses", safeId(input.pipelineId, "pipeline ID"));
  await add("pipeline-manifest", join(analysisRoot, "pipeline.json"));
  await add("application-cfg", join(analysisRoot, "application-cfg.json"));
  for (const occurrenceId of input.occurrenceIds) {
    const abcRoot = join(analysisRoot, "abc", safeId(occurrenceId, "occurrence ID"));
    await add("raw", join(abcRoot, "raw"));
    await add("graph", join(abcRoot, "graph"));
    await add("cfg", join(abcRoot, "cfg"));
    await add("sir", join(abcRoot, "sir"));
    await add("module-bindings", join(abcRoot, "module-bindings.json"));
    await add("recovery-context", join(abcRoot, "recovery-context.json"));
    await add("source-units", join(abcRoot, "source-units.json"));
    await add("source", join(abcRoot, "source-project"));
    await add("attempts", join(abcRoot, ".attempts"));
  }
  const total = await measurePath(root);
  const fileSystem = await statfs(root);
  return { measuredAt: new Date().toISOString(), totalBytes: total.byteSize,
    availableBytes: fileSystem.bavail * fileSystem.bsize, categories: mergeCategories(categories) };
}

export async function checkProjectDisk(
  input: StorageLayoutInput,
  policy: ProjectStoragePolicy,
  stage: string,
  abcByteSize: number,
): Promise<ProjectDiskCheck> {
  const root = resolve(input.projectRoot);
  const fileSystem = await statfs(root);
  const availableBytes = fileSystem.bavail * fileSystem.bsize;
  const currentProjectBytes = policy.maximumProjectBytes === undefined ? null : (await measurePath(root)).byteSize;
  const estimatedAdditionalBytes = estimateStageBytes(stage, abcByteSize);
  const afterEstimate = (currentProjectBytes ?? 0) + estimatedAdditionalBytes;
  const reserveNeeded = estimatedAdditionalBytes + policy.minimumFreeBytes;
  const exceedsMaximum = policy.maximumProjectBytes !== undefined && afterEstimate > policy.maximumProjectBytes;
  const lacksFreeSpace = availableBytes < reserveNeeded;
  const reason = exceedsMaximum
    ? `Stage ${stage} could grow the project to about ${formatBytes(afterEstimate)}, above the configured limit ${formatBytes(policy.maximumProjectBytes!)}`
    : lacksFreeSpace
      ? `Stage ${stage} may need ${formatBytes(estimatedAdditionalBytes)} plus ${formatBytes(policy.minimumFreeBytes)} reserved space, but only ${formatBytes(availableBytes)} is available`
      : null;
  return { stage, currentProjectBytes, availableBytes,
    estimatedAdditionalBytes, minimumFreeBytes: policy.minimumFreeBytes,
    maximumProjectBytes: policy.maximumProjectBytes ?? null, allowed: reason === null, reason };
}

export async function measureAnalysisStageBytes(input: StorageLayoutInput, stage: string): Promise<number> {
  const root = resolve(input.projectRoot);
  const analysisRoot = join(root, "analyses", safeId(input.pipelineId, "pipeline ID"));
  const paths: string[] = [];
  if (stage === "inspect") paths.push(join(root, "objects"));
  if (stage === "application-cfg") paths.push(join(analysisRoot, "application-cfg.json"));
  if (stage === "index") paths.push(join(root, "index.sqlite"), join(root, "index.sqlite-wal"), join(root, "index.sqlite-shm"));
  const childName = stage === "raw" ? ["raw"]
    : stage === "raw-graph" ? ["raw", "graph"]
    : stage === "cfg" ? ["cfg"]
    : stage === "sir" ? ["sir"]
    : stage === "module-bindings" ? ["module-bindings.json"]
    : stage === "recovery-context" ? ["recovery-context.json", "source-units.json"]
    : stage === "source" ? ["source-project"] : [];
  for (const occurrenceId of input.occurrenceIds) {
    const abcRoot = join(analysisRoot, "abc", safeId(occurrenceId, "occurrence ID"));
    for (const name of childName) paths.push(join(abcRoot, name));
  }
  let bytes = 0;
  for (const path of paths) bytes += (await measurePath(contained(root, path))).byteSize;
  return bytes;
}

export async function planProjectCleanup(
  input: StorageLayoutInput,
  mode: ProjectStorageMode,
): Promise<ProjectCleanupResult> {
  const root = resolve(input.projectRoot);
  const analysisRoot = join(root, "analyses", safeId(input.pipelineId, "pipeline ID"));
  const actions: ProjectCleanupAction[] = [];
  const add = async (category: string, path: string) => {
    const target = contained(root, path); const measured = await measurePath(target);
    if (measured.pathCount > 0) actions.push({ category, relativePath: portable(root, target), byteSize: measured.byteSize });
  };
  for (const occurrenceId of input.occurrenceIds) {
    const abcRoot = join(analysisRoot, "abc", safeId(occurrenceId, "occurrence ID"));
    await add("attempts", join(abcRoot, ".attempts"));
    if (mode === "debug") continue;
    await add("graph", join(abcRoot, "graph"));
    await add("cfg", join(abcRoot, "cfg"));
    await add("sir", join(abcRoot, "sir"));
    if (mode === "source") {
      await add("raw", join(abcRoot, "raw"));
      await add("module-bindings", join(abcRoot, "module-bindings.json"));
      await add("recovery-context", join(abcRoot, "recovery-context.json"));
    }
  }
  if (mode === "source") await add("application-cfg", join(analysisRoot, "application-cfg.json"));
  const formalActions = actions.filter((item) => item.category !== "attempts");
  const allowed = input.completed || formalActions.length === 0;
  return { schemaVersion: 1, kind: "project-storage-cleanup", mode, execute: false, allowed,
    reason: allowed ? null : "Formal analysis layers are cleaned only after the source and index stages complete",
    reclaimableBytes: actions.reduce((sum, item) => sum + item.byteSize, 0), reclaimedBytes: 0,
    actions, measuredAt: new Date().toISOString() };
}

export async function executeProjectCleanup(
  input: StorageLayoutInput,
  mode: ProjectStorageMode,
): Promise<ProjectCleanupResult> {
  const plan = await planProjectCleanup(input, mode);
  if (!plan.allowed) return { ...plan, execute: true };
  const root = resolve(input.projectRoot);
  for (const action of plan.actions) {
    const target = contained(root, join(root, action.relativePath));
    await rm(target, { recursive: true, force: true });
  }
  return { ...plan, execute: true, reclaimedBytes: plan.reclaimableBytes };
}

export function estimateStageBytes(stage: string, abcByteSize: number): number {
  positiveSafeInteger(abcByteSize, "abcByteSize", true);
  const multiplier = stage === "inspect" ? 2
    : stage === "profile" ? 1
    : stage === "raw" ? 80
    : stage === "raw-graph" ? 140
    : stage === "cfg" ? 50
    : stage === "application-cfg" ? 5
    : stage === "sir" ? 650
    : stage === "module-bindings" ? 10
    : stage === "recovery-context" ? 20
    : stage === "source" ? 550
    : stage === "index" ? 120 : 1;
  return Math.max(16 * MIB, Math.ceil(abcByteSize * multiplier));
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes; let unit = -1;
  do { value /= 1024; unit += 1; } while (value >= 1024 && unit < units.length - 1);
  return `${value.toFixed(value >= 10 ? 1 : 2)} ${units[unit]}`;
}

async function measurePath(path: string): Promise<{ byteSize: number; pathCount: number }> {
  let metadata;
  try { metadata = await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { byteSize: 0, pathCount: 0 }; throw error; }
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) return { byteSize: metadata.size, pathCount: 1 };
  let byteSize = metadata.size; let pathCount = 1;
  for (const entry of await readdir(path)) {
    const measured = await measurePath(join(path, entry)); byteSize += measured.byteSize; pathCount += measured.pathCount;
  }
  return { byteSize, pathCount };
}

function mergeCategories(categories: readonly ProjectStorageCategory[]): ProjectStorageCategory[] {
  const merged = new Map<string, { byteSize: number; pathCount: number }>();
  for (const category of categories) {
    const current = merged.get(category.name) ?? { byteSize: 0, pathCount: 0 };
    current.byteSize += category.byteSize; current.pathCount += category.pathCount; merged.set(category.name, current);
  }
  return [...merged].map(([name, value]) => ({ name, ...value })).sort((a, b) => b.byteSize - a.byteSize);
}

function contained(root: string, path: string): string {
  const target = resolve(path); const relation = relative(root, target);
  if (relation === ".." || relation.startsWith(`..${sep}`)) throw new Error(`Storage path escapes project: ${path}`);
  return target;
}

function portable(root: string, path: string): string {
  return relative(root, path).split(sep).join("/");
}

function safeId(value: string, label: string): string {
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(value)) throw new Error(`Invalid ${label}`); return value;
}

function positiveSafeInteger(value: number, label: string, zeroAllowed: boolean): void {
  if (!Number.isSafeInteger(value) || value < (zeroAllowed ? 0 : 1)) throw new Error(`${label} must be ${zeroAllowed ? "a non-negative" : "a positive"} safe integer`);
}
