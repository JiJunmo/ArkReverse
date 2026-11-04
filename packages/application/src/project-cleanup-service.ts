import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, readFile, readdir, rename, rm } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { atomicWriteJson, type Sha256Hash } from "@arkreverse/storage";
import type { IndexService } from "@arkreverse/index";
import type { ProjectService } from "./project-service.js";

export class ProjectCleanupError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
export interface CleanupPlan {
  readonly schemaVersion: 1; readonly kind: "project-cleanup-plan"; readonly planId: string;
  readonly projectId: string; readonly scope: "unreferenced" | "analysis"; readonly analysisId: string | null;
  readonly stateRevision: number; readonly rootsDigest: string; readonly digest: string;
  readonly files: readonly { path: string; size: number; hash: string; artifactId: Sha256Hash | null }[];
  readonly reclaimableBytes: number; readonly retainedObjects: number; readonly createdAt: string;
}
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const DERIVED = /^application\/vnd\.arkreverse\./;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Preview first, revalidate all roots, then quarantine exact files. Unknown references retain objects. */
export class ProjectCleanupService {
  constructor(private readonly project: ProjectService, private readonly index: IndexService) {}

  async preview(input: { scope?: "unreferenced" | "analysis"; analysisId?: string } = {}): Promise<CleanupPlan> {
    this.assertIdle();
    const plan = await this.build(input.scope ?? "unreferenced", input.analysisId ?? null, randomUUID(), new Date().toISOString());
    if (!this.project.readOnly) await atomicWriteJson(this.planPath(plan.planId), plan);
    return plan;
  }
  async execute(planId: string, expectedDigest: string) {
    const release = this.project.beginMutation("project cleanup");
    try { return await this.executeExclusive(planId, expectedDigest); } finally { release(); }
  }
  private async executeExclusive(planId: string, expectedDigest: string) {
    this.assertIdle();
    if (this.project.readOnly) throw new ProjectCleanupError("PROJECT_READ_ONLY", "Cleanup requires a writable project");
    if (!UUID.test(planId) || !/^[0-9a-f]{64}$/.test(expectedDigest)) throw new ProjectCleanupError("INVALID_PLAN", "Invalid cleanup plan identity");
    const plan = JSON.parse(await readFile(this.planPath(planId), "utf8")) as CleanupPlan;
    const fresh = await this.build(plan.scope, plan.analysisId, planId, plan.createdAt);
    if (plan.digest !== expectedDigest || fresh.digest !== expectedDigest || digest(unsigned(plan)) !== expectedDigest)
      throw new ProjectCleanupError("CLEANUP_STALE", "Cleanup plan or project changed; generate a fresh preview");
    if ((await this.project.runs()).some(run => run.status === "running")) throw new ProjectCleanupError("PROJECT_BUSY", "Analysis is active");
    const quarantine = join(this.project.root, ".arkreverse", "cleanup-quarantine", planId);
    await mkdir(quarantine, { recursive: true });
    const moved: { from: string; to: string }[] = [];
    const report = join(this.project.root, ".arkreverse", "cleanup-reports", `${planId}.json`);
    await atomicWriteJson(report, { status: "moving", plan });
    let committed = false;
    try {
      for (const file of plan.files) {
        const from = await regularPath(this.project.root, file.path), to = join(quarantine, file.path);
        await mkdir(dirname(to), { recursive: true }); await rename(from, to); moved.push({ from, to });
        await atomicWriteJson(report, { status: "moving", plan, moved: moved.map(item => relative(this.project.root, item.to)) });
      }
      await this.project.pruneUnreferencedArtifacts(plan.stateRevision,
        plan.files.flatMap(file => file.artifactId === null ? [] : [file.artifactId]));
      committed = true;
      await atomicWriteJson(report, { status: "committed", plan, moved: moved.map(item => relative(this.project.root, item.to)) });
      await rm(quarantine, { recursive: true });
      const result = { planId, removedFiles: plan.files.length, reclaimedBytes: plan.reclaimableBytes,
        reportPath: report, completedAt: new Date().toISOString() };
      await atomicWriteJson(report, { status: "completed", ...result }); await rm(this.planPath(planId)); return result;
    } catch (error) {
      if (!committed) for (const item of moved.reverse()) await rename(item.to, item.from);
      await atomicWriteJson(report, { status: committed ? "committed-needs-quarantine-cleanup" : "rolled-back", plan,
        error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }
  private assertIdle(): void {
    // Other adapters additionally gate service-owned jobs and source generation before entering here.
    if (!this.index) throw new ProjectCleanupError("INDEX_UNAVAILABLE", "Index roots are required for safe cleanup");
  }
  private planPath(id: string): string { return join(this.project.root, ".arkreverse", "cleanup-plans", `${id}.json`); }

  private async build(scope: CleanupPlan["scope"], analysisId: string | null, planId: string, createdAt: string): Promise<CleanupPlan> {
    if (!["analysis", "unreferenced"].includes(scope)) throw new ProjectCleanupError("INVALID_SCOPE", "Invalid cleanup scope");
    const state = await this.project.state(), runs = await this.project.runs();
    if (runs.some(run => run.status === "running")) throw new ProjectCleanupError("PROJECT_BUSY", "Analysis is active");
    const remove = new Set<string>();
    if (scope === "analysis") {
      if (analysisId === null || !UUID.test(analysisId)) throw new ProjectCleanupError("INVALID_ANALYSIS", "Invalid analysis identity");
      const current = runs.find(run => run.kind === "lightweight-baseline-v1" && run.status === "completed");
      const run = runs.find(run => run.runId === analysisId || run.config.taskId === analysisId);
      if (current !== undefined && current.runId === run?.runId)
        throw new ProjectCleanupError("CURRENT_RESULT_PROTECTED", "Current source context is in use; keep this result or move the whole project to trash");
      if (run !== undefined) remove.add(`runs/${run.runId}.json`);
      const legacy = join(this.project.root, "analyses", analysisId);
      const metadata = await readFile(join(legacy, "pipeline.json"), "utf8").catch(error => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error;
      });
      if (metadata !== null) {
        const manifest = JSON.parse(metadata);
        if (manifest.pipelineId !== analysisId || manifest.projectId !== this.project.manifest.projectId)
          throw new ProjectCleanupError("INVALID_ANALYSIS", "Analysis does not belong to this project");
        if (["running", "cancelling"].includes(manifest.state)) throw new ProjectCleanupError("PROJECT_BUSY", "Legacy analysis is active");
        for (const path of await filesUnder(this.project.root, `analyses/${analysisId}`)) remove.add(path);
      }
      if (!remove.size) throw new ProjectCleanupError("NOT_FOUND", "Analysis result not found");
    }
    const indexedPaths = this.index.referencedFilePaths();
    for (const path of indexedPaths) remove.delete(relative(this.project.root, resolve(this.project.root, path)).split(sep).join("/"));
    const roots = new Set(this.index.artifactReferences()); const rootHashes: [string, string][] = [];
    for (const occurrence of state.occurrences) {
      const artifact = state.artifacts[occurrence.artifactId];
      if (!occurrence.sourcePath.startsWith("arkreverse:") || artifact === undefined || !DERIVED.test(artifact.mediaKind)) roots.add(occurrence.artifactId);
    }
    for (const path of await filesUnder(this.project.root)) {
      if (remove.has(path) || path === "state.json" || path.startsWith("objects/") || path.startsWith("code-cache/") ||
          /^\.arkreverse\/cleanup-(?:plans|reports|quarantine)\//.test(path) || !/\.(?:json|jsonl)$/.test(path)) continue;
      rootHashes.push([path, await collectReferences(await regularPath(this.project.root, path), roots)]);
    }
    const queue = [...roots]; const visited = new Set<string>();
    while (queue.length) {
      const id = queue.pop()!; if (visited.has(id)) continue; visited.add(id);
      const artifact = state.artifacts[id as Sha256Hash];
      if (artifact === undefined || !DERIVED.test(artifact.mediaKind)) continue;
      const before = new Set(roots); const hash = await collectReferences(this.project.artifacts.objectPath(artifact.artifactId), roots);
      rootHashes.push([`object:${id}`, hash]); for (const value of roots) if (!before.has(value)) queue.push(value);
    }
    const candidates = [...remove].map(path => ({ path, artifactId: null as Sha256Hash | null }));
    let retainedObjects = 0;
    for (const path of await filesUnder(this.project.root, "objects/sha256")) {
      const hex = path.split("/").at(-1)!;
      if (!/^[0-9a-f]{64}$/.test(hex)) continue;
      const id: Sha256Hash = `sha256:${hex}`, artifact = state.artifacts[id];
      if (roots.has(id) || (artifact !== undefined && !DERIVED.test(artifact.mediaKind))) { retainedObjects++; continue; }
      candidates.push({ path, artifactId: id });
    }
    const files = [];
    for (const candidate of candidates.sort((a, b) => a.path.localeCompare(b.path))) {
      const path = await regularPath(this.project.root, candidate.path), info = await lstat(path);
      files.push({ ...candidate, size: info.size, hash: await collectReferences(path) });
    }
    const unsignedPlan = { schemaVersion: 1 as const, kind: "project-cleanup-plan" as const, planId,
      projectId: this.project.manifest.projectId, scope, analysisId, stateRevision: state.revision,
      rootsDigest: digest({ roots: [...roots].sort(), indexedPaths, metadata: rootHashes.sort(), state,
        annotationRevision: this.index.annotationSnapshot().revision }), files,
      reclaimableBytes: files.reduce((sum, item) => sum + item.size, 0), retainedObjects, createdAt };
    return { ...unsignedPlan, digest: digest(unsignedPlan) };
  }
}

function unsigned(plan: CleanupPlan) { const { digest: _digest, ...value } = plan; return value; }
async function regularPath(root: string, path: string): Promise<string> {
  const target = resolve(root, path), sub = relative(root, target);
  if (!sub || sub.startsWith(`..${sep}`) || sub === "..") throw new ProjectCleanupError("INVALID_PATH", "Cleanup path escapes project");
  let current = root;
  for (const part of sub.split(sep)) {
    current = join(current, part); if ((await lstat(current)).isSymbolicLink()) throw new ProjectCleanupError("UNSAFE_SYMLINK", "Cleanup refuses symbolic links");
  }
  if (!(await lstat(target)).isFile()) throw new ProjectCleanupError("INVALID_PATH", "Cleanup requires regular files");
  return target;
}
async function filesUnder(root: string, relativeRoot = ""): Promise<string[]> {
  const output: string[] = [];
  async function visit(path: string): Promise<void> {
    let entries; try { entries = await readdir(join(root, path), { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    for (const entry of entries) {
      const name = path ? `${path}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) throw new ProjectCleanupError("UNSAFE_SYMLINK", `Cleanup cannot prove references through ${name}`);
      if (entry.isDirectory()) { if (!/^\.arkreverse\/cleanup-(plans|reports|quarantine)$/.test(name)) await visit(name); }
      else if (entry.isFile()) output.push(name);
    }
  }
  await visit(relativeRoot); return output;
}
async function collectReferences(path: string, refs?: Set<string>): Promise<string> {
  const hash = createHash("sha256"); let tail = "";
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk); if (refs !== undefined) {
      const text = tail + chunk.toString("utf8");
      for (const match of text.matchAll(/sha256:[0-9a-f]{64}/g)) refs.add(match[0]); tail = text.slice(-128);
    }
  }
  return hash.digest("hex");
}

export async function trashProjectDirectory(root: string, projectId: string, trashRoot = join(homedir(), ".Trash")) {
  const manifest = JSON.parse(await readFile(await regularPath(root, "project.json"), "utf8"));
  if (manifest.projectId !== projectId) throw new ProjectCleanupError("PROJECT_CHANGED", "Project identity changed");
  try { await lstat(join(root, "project.lock")); throw new ProjectCleanupError("PROJECT_BUSY", "Close the project before moving it to trash"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const destination = join(resolve(trashRoot), `${manifest.name.replace(/[^\p{L}\p{N}._-]/gu, "_")}-${randomUUID()}.arkr`);
  if (!relative(resolve(root), destination).startsWith("..")) throw new ProjectCleanupError("INVALID_PATH", "Trash must be outside project");
  await mkdir(trashRoot, { recursive: true }); await rename(root, destination);
  return { projectId, scope: "workspace", trashed: true, destination };
}

/** Recovery runs only after the project writer lock is acquired. Uncommitted moves are restored. */
export async function recoverProjectCleanup(root: string): Promise<void> {
  const reports = join(root, ".arkreverse", "cleanup-reports");
  let names: string[];
  try { names = await readdir(reports); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  for (const name of names.filter(name => /^[0-9a-f-]{36}\.json$/.test(name))) {
    const path = join(reports, name); const report = JSON.parse(await readFile(path, "utf8"));
    if (!["moving", "committed", "committed-needs-quarantine-cleanup"].includes(report.status)) continue;
    const plan = report.plan as CleanupPlan;
    if (!UUID.test(plan?.planId) || !Array.isArray(plan.files) || digest(unsigned(plan)) !== plan.digest)
      throw new ProjectCleanupError("INVALID_JOURNAL", "Cleanup recovery journal is invalid");
    const quarantine = join(root, ".arkreverse", "cleanup-quarantine", plan.planId);
    const state = JSON.parse(await readFile(join(root, "state.json"), "utf8"));
    const manifest = JSON.parse(await readFile(join(root, "project.json"), "utf8"));
    if (manifest.projectId !== plan.projectId) throw new ProjectCleanupError("INVALID_JOURNAL", "Cleanup journal belongs to another project");
    const committed = report.status !== "moving" || state.revision === plan.stateRevision + 1;
    if (!committed && state.revision !== plan.stateRevision)
      throw new ProjectCleanupError("RECOVERY_CONFLICT", "Project state no longer matches cleanup journal");
    if (!committed) {
      for (const file of plan.files) {
        let stored: string;
        try { stored = await regularPath(quarantine, file.path); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
        const destination = resolve(root, file.path);
        if (relative(root, destination).startsWith("..")) throw new ProjectCleanupError("INVALID_JOURNAL", "Recovery path escapes project");
        try { await lstat(destination); throw new ProjectCleanupError("RECOVERY_CONFLICT", "Cleanup recovery target already exists"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        await mkdir(dirname(destination), { recursive: true }); await rename(stored, destination);
      }
    }
    await rm(quarantine, { recursive: true, force: true });
    await atomicWriteJson(path, { ...report, status: !committed ? "recovered-rollback" : "recovered-complete",
      recoveredAt: new Date().toISOString() });
  }
}
