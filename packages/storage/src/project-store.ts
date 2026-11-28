import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { access, cp, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { atomicWriteJson, readTextFileWithRetry, syncDirectory } from "./atomic-file.js";
import { ProjectLockError, StorageError } from "./errors.js";
import {
  PROJECT_SCHEMA_VERSION,
  type AnalysisRunRecord,
  type ArtifactOccurrence,
  type ProjectLayout,
  type ProjectLockRecord,
  type ProjectManifest,
  type ProjectState,
  type RunStatus,
  type Sha256Hash,
  type StoredArtifact,
} from "./model.js";

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CURRENT_PROCESS_START_ID = `${process.pid}:${Math.floor(Date.now() - process.uptime() * 1_000)}`;

export interface CreateProjectOptions {
  readonly name?: string;
  readonly createdBy?: string;
  readonly settings?: Readonly<Record<string, unknown>>;
}

export interface OpenProjectOptions {
  readonly recoverInvalidLock?: boolean;
  /** Opens existing state without acquiring a writer lock, migrating, recovering runs, or creating directories. */
  readonly readOnly?: boolean;
}

export class ProjectStore {
  readonly layout: ProjectLayout;
  readonly manifest: ProjectManifest;
  readonly sessionId: string;
  readonly readOnly: boolean;
  private lockHeld: boolean;
  private open = true;

  private constructor(layout: ProjectLayout, manifest: ProjectManifest, sessionId: string,
                      readOnly = false, lockHeld = true) {
    this.layout = layout;
    this.manifest = manifest;
    this.sessionId = sessionId;
    this.readOnly = readOnly;
    this.lockHeld = lockHeld;
  }

  static async create(directory: string, options: CreateProjectOptions = {}): Promise<ProjectStore> {
    const target = resolve(directory);
    const parent = dirname(target);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    const temporary = join(parent, `.${basename(target)}.${randomUUID()}.creating`);
    const createdAt = new Date().toISOString();
    const manifest: ProjectManifest = {
      schemaVersion: PROJECT_SCHEMA_VERSION,
      projectId: randomUUID(),
      name: options.name ?? basename(target).replace(/\.arkr$/, ""),
      createdAt,
      createdBy: options.createdBy ?? "arkreverse-dev",
      settings: options.settings ?? {},
    };
    const state: ProjectState = {
      schemaVersion: PROJECT_SCHEMA_VERSION,
      revision: 0,
      artifacts: {},
      occurrences: [],
    };
    try {
      await mkdir(temporary, { mode: 0o700 });
      const temporaryLayout = projectLayout(temporary);
      await initializeLayout(temporaryLayout);
      await atomicWriteJson(temporaryLayout.manifest, manifest);
      await atomicWriteJson(temporaryLayout.state, state);
      await rename(temporary, target).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "EEXIST" || error.code === "ENOTEMPTY") {
          throw new StorageError("PROJECT_EXISTS", `Project directory already exists: ${target}`);
        }
        throw error;
      });
      await syncDirectory(parent);
    } catch (error) {
      await rm(temporary, { recursive: true, force: true });
      throw error;
    }
    return ProjectStore.open(target);
  }

  static async open(directory: string, options: OpenProjectOptions = {}): Promise<ProjectStore> {
    const layout = projectLayout(directory);
    await access(layout.manifest).catch((error: unknown) => {
      throw new StorageError("PROJECT_MANIFEST_MISSING", `Project manifest is missing: ${layout.manifest}`, { cause: error });
    });
    const originalManifest = record(await readJson(layout.manifest), "project manifest");
    const originalVersion = integerProperty(originalManifest, "schemaVersion", "project manifest");
    if (originalVersion > PROJECT_SCHEMA_VERSION) {
      throw new StorageError("PROJECT_SCHEMA_NEWER", `Project schema ${originalVersion} is newer than supported schema ${PROJECT_SCHEMA_VERSION}`);
    }
    if (options.readOnly === true) {
      if (originalVersion < PROJECT_SCHEMA_VERSION) {
        throw new StorageError("PROJECT_SCHEMA_MIGRATION_REQUIRED",
          `Project schema ${originalVersion} requires a writable migration to ${PROJECT_SCHEMA_VERSION}`);
      }
      return new ProjectStore(layout, validateManifest(originalManifest), `readonly-${randomUUID()}`, true, false);
    }
    await initializeLayout(layout);
    const sessionId = randomUUID();
    const provisionalProjectId = typeof originalManifest.projectId === "string" && originalManifest.projectId.length > 0
      ? originalManifest.projectId
      : randomUUID();
    await acquireLock(layout, provisionalProjectId, sessionId, options);
    try {
      if (originalVersion < PROJECT_SCHEMA_VERSION) {
        await migrateProject(layout, originalManifest, originalVersion, provisionalProjectId);
      }
      const manifest = validateManifest(await readJson(layout.manifest));
      const store = new ProjectStore(layout, manifest, sessionId);
      await store.recoverInterruptedRuns();
      return store;
    } catch (error) {
      await releaseLockFile(layout, sessionId);
      throw error;
    }
  }

  async readState(): Promise<ProjectState> {
    this.assertOpen();
    return validateState(await readJson(this.layout.state));
  }

  async recordArtifact(artifact: StoredArtifact, occurrence: ArtifactOccurrence): Promise<ProjectState> {
    this.assertWritable();
    const state = await this.readState();
    const existing = state.artifacts[artifact.artifactId];
    if (existing !== undefined && (existing.byteSize !== artifact.byteSize || existing.objectHash !== artifact.objectHash)) {
      throw new StorageError("ARTIFACT_ID_CONFLICT", `Artifact identity conflicts with stored metadata: ${artifact.artifactId}`);
    }
    if (state.occurrences.some((item) => item.occurrenceId === occurrence.occurrenceId)) {
      throw new StorageError("OCCURRENCE_ID_CONFLICT", `Occurrence already exists: ${occurrence.occurrenceId}`);
    }
    if (occurrence.parentOccurrenceId !== undefined && !state.occurrences.some((item) => item.occurrenceId === occurrence.parentOccurrenceId)) {
      throw new StorageError("OCCURRENCE_PARENT_MISSING", `Occurrence parent does not exist: ${occurrence.parentOccurrenceId}`);
    }
    const next: ProjectState = {
      ...state,
      revision: state.revision + 1,
      artifacts: { ...state.artifacts, [artifact.artifactId]: existing ?? artifact },
      occurrences: [...state.occurrences, occurrence],
    };
    await atomicWriteJson(this.layout.state, next);
    return next;
  }

  async beginRun(input: {
    readonly kind: string;
    readonly artifactIds?: readonly Sha256Hash[];
    readonly config?: Readonly<Record<string, unknown>>;
  }): Promise<AnalysisRunRecord> {
    this.assertWritable();
    if (input.kind.length === 0) throw new StorageError("RUN_KIND_INVALID", "Run kind must not be empty");
    const state = await this.readState();
    for (const artifactId of input.artifactIds ?? []) {
      if (state.artifacts[artifactId] === undefined) {
        throw new StorageError("RUN_ARTIFACT_MISSING", `Run input artifact is not registered: ${artifactId}`);
      }
    }
    const now = new Date().toISOString();
    const run: AnalysisRunRecord = {
      schemaVersion: PROJECT_SCHEMA_VERSION,
      runId: randomUUID(),
      kind: input.kind,
      status: "running",
      ownerSessionId: this.sessionId,
      artifactIds: input.artifactIds ?? [],
      config: input.config ?? {},
      createdAt: now,
      updatedAt: now,
    };
    await atomicWriteJson(this.runPath(run.runId), run);
    return run;
  }

  async pruneUnreferencedArtifacts(expectedRevision: number, ids: readonly Sha256Hash[]): Promise<void> {
    this.assertWritable(); const state = await this.readState();
    if (state.revision !== expectedRevision) throw new StorageError("CLEANUP_STALE", "Project state changed since cleanup preview");
    const remove = new Set(ids);
    const retainedOccurrences = state.occurrences.filter(item => !remove.has(item.artifactId));
    const retainedIds = new Set(retainedOccurrences.map(item => item.occurrenceId));
    if (retainedOccurrences.some(item => item.parentOccurrenceId !== undefined && !retainedIds.has(item.parentOccurrenceId)))
      throw new StorageError("CLEANUP_REFERENCED", "Cleanup would detach a retained input occurrence");
    if (state.occurrences.some(item => remove.has(item.artifactId) && !item.sourcePath.startsWith("arkreverse:")))
      throw new StorageError("CLEANUP_INPUT_PROTECTED", "Imported input occurrences cannot be reclaimed");
    await atomicWriteJson(this.layout.state, { ...state, revision: state.revision + 1,
      artifacts: Object.fromEntries(Object.entries(state.artifacts).filter(([id]) => !remove.has(id as Sha256Hash))),
      occurrences: retainedOccurrences });
  }

  async finishRun(
    runId: string,
    status: Exclude<RunStatus, "running" | "interrupted">,
    details: {
      readonly resultArtifactIds?: readonly Sha256Hash[];
      readonly failure?: { readonly code: string; readonly message: string };
    } = {},
  ): Promise<AnalysisRunRecord> {
    this.assertWritable();
    const current = await this.readRun(runId);
    if (current.status !== "running") {
      throw new StorageError("RUN_NOT_ACTIVE", `Run is already ${current.status}: ${runId}`);
    }
    if (current.ownerSessionId !== this.sessionId) {
      throw new StorageError("RUN_SESSION_MISMATCH", `Run belongs to another project session: ${runId}`);
    }
    const now = new Date().toISOString();
    const next: AnalysisRunRecord = {
      ...current,
      status,
      updatedAt: now,
      completedAt: now,
      ...(details.resultArtifactIds === undefined ? {} : { resultArtifactIds: details.resultArtifactIds }),
      ...(details.failure === undefined ? {} : { failure: details.failure }),
    };
    await atomicWriteJson(this.runPath(runId), next);
    return next;
  }

  async readRun(runId: string): Promise<AnalysisRunRecord> {
    this.assertOpen();
    assertSafeId(runId, "run ID");
    return validateRun(await readJson(this.runPath(runId)));
  }

  async listRuns(): Promise<readonly AnalysisRunRecord[]> {
    this.assertOpen();
    const entries = await readdir(this.layout.runs, { withFileTypes: true });
    const runs: AnalysisRunRecord[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      runs.push(validateRun(await readJson(join(this.layout.runs, entry.name))));
    }
    return runs.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  async close(): Promise<void> {
    if (!this.open) return;
    if (!this.lockHeld) { this.open = false; return; }
    await this.interruptOwnedRuns("project-session-closed");
    await this.releaseLock();
    this.open = false;
  }

  private async recoverInterruptedRuns(): Promise<void> {
    for (const run of await this.listRuns()) {
      if (run.status !== "running" || run.ownerSessionId === this.sessionId) continue;
      await this.interruptRun(run, "stale-session");
    }
  }

  private async interruptOwnedRuns(reason: "project-session-closed"): Promise<void> {
    for (const run of await this.listRuns()) {
      if (run.status === "running" && run.ownerSessionId === this.sessionId) await this.interruptRun(run, reason);
    }
  }

  private async interruptRun(run: AnalysisRunRecord, reason: "stale-session" | "project-session-closed"): Promise<void> {
    const now = new Date().toISOString();
    const interrupted: AnalysisRunRecord = {
      ...run,
      status: "interrupted",
      updatedAt: now,
      completedAt: now,
      interruption: { reason, recoveredAt: now },
    };
    await atomicWriteJson(this.runPath(run.runId), interrupted);
  }

  private runPath(runId: string): string {
    assertSafeId(runId, "run ID");
    return join(this.layout.runs, `${runId}.json`);
  }

  private async releaseLock(): Promise<void> {
    if (!this.lockHeld) return;
    try {
      const record = validateLock(await readJson(this.layout.lock));
      if (record.sessionId !== this.sessionId) {
        throw new StorageError("PROJECT_LOCK_OWNERSHIP_LOST", "Project lock was replaced by another session");
      }
      await rm(this.layout.lock);
      await syncDirectory(this.layout.root);
    } finally {
      this.lockHeld = false;
    }
  }

  private assertOpen(): void {
    if (!this.open) throw new StorageError("PROJECT_CLOSED", "Project session is closed");
  }

  private assertWritable(): void {
    this.assertOpen();
    if (this.readOnly) throw new StorageError("PROJECT_READ_ONLY", "Project session is read-only");
  }
}

export function projectLayout(directory: string): ProjectLayout {
  const root = resolve(directory);
  return {
    root,
    manifest: join(root, "project.json"),
    state: join(root, "state.json"),
    lock: join(root, "project.lock"),
    objects: join(root, "objects"),
    runs: join(root, "runs"),
    overlays: join(root, "overlays"),
    exports: join(root, "exports"),
    logs: join(root, "logs"),
    temporary: join(root, "tmp"),
    migrationBackups: join(root, "migration-backups"),
    codeCache: join(root, "code-cache"),
  };
}

async function initializeLayout(layout: ProjectLayout): Promise<void> {
  for (const path of [layout.objects, layout.runs, layout.overlays, layout.exports, layout.logs, layout.temporary,
    layout.migrationBackups, layout.codeCache]) {
    await mkdir(path, { recursive: true, mode: 0o700 });
  }
}

async function acquireLock(
  layout: ProjectLayout,
  projectId: string,
  sessionId: string,
  options: OpenProjectOptions,
): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const record: ProjectLockRecord = {
      schemaVersion: PROJECT_SCHEMA_VERSION,
      projectId,
      hostname: hostname(),
      pid: process.pid,
      processStartId: CURRENT_PROCESS_START_ID,
      sessionId,
      acquiredAt: new Date().toISOString(),
    };
    try {
      const file = await open(layout.lock, "wx", 0o600);
      try {
        await file.writeFile(`${JSON.stringify(record, null, 2)}\n`);
        await file.sync();
      } finally {
        await file.close();
      }
      await syncDirectory(layout.root);
      return;
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
      let holder: ProjectLockRecord;
      try {
        holder = validateLock(await readJson(layout.lock));
      } catch (lockError) {
        if (!options.recoverInvalidLock) {
          throw new ProjectLockError("Project lock is unreadable; explicit invalid-lock recovery is required");
        }
        await archiveStaleLock(layout, "invalid");
        continue;
      }
      if (holder.projectId !== projectId) {
        throw new ProjectLockError("Project lock belongs to a different project identity", holder);
      }
      if (await lockOwnerIsAlive(holder)) {
        throw new ProjectLockError(`Project is already open by PID ${holder.pid} on ${holder.hostname}`, holder);
      }
      await archiveStaleLock(layout, holder.sessionId);
    }
  }
  throw new ProjectLockError("Unable to acquire project lock after stale-lock recovery");
}

async function archiveStaleLock(layout: ProjectLayout, label: string): Promise<void> {
  const safeLabel = label.replaceAll(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
  await mkdir(layout.logs, { recursive: true, mode: 0o700 });
  await rename(layout.lock, join(layout.logs, `stale-lock-${Date.now()}-${safeLabel}.json`));
  await syncDirectory(layout.root);
}

async function lockOwnerIsAlive(record: ProjectLockRecord): Promise<boolean> {
  if (record.hostname !== hostname()) return true;
  try {
    process.kill(record.pid, 0);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    return true;
  }
  if (record.pid === process.pid) return record.processStartId === CURRENT_PROCESS_START_ID;
  // Node exposes liveness but not another process's start time without a subprocess.
  // A live, same-host PID is therefore treated conservatively as the lock owner.
  return true;
}

async function migrateProject(
  layout: ProjectLayout,
  raw: Record<string, unknown>,
  version: number,
  projectId: string,
): Promise<void> {
  const backup = join(layout.migrationBackups, `project-v${version}-${Date.now()}`);
  await mkdir(backup, { mode: 0o700 });
  await cp(layout.manifest, join(backup, "project.json"), { errorOnExist: true });
  await access(layout.state).then(
    () => cp(layout.state, join(backup, "state.json"), { errorOnExist: true }),
    () => Promise.resolve(),
  );
  if (version !== 0) throw new StorageError("PROJECT_SCHEMA_UNSUPPORTED", `No migration is defined from project schema ${version}`);
  const migratedManifest: ProjectManifest = {
    schemaVersion: PROJECT_SCHEMA_VERSION,
    projectId,
    name: typeof raw.name === "string" && raw.name.length > 0 ? raw.name : basename(layout.root).replace(/\.arkr$/, ""),
    createdAt: typeof raw.createdAt === "string" && raw.createdAt.length > 0 ? raw.createdAt : new Date().toISOString(),
    createdBy: typeof raw.createdBy === "string" && raw.createdBy.length > 0 ? raw.createdBy : "arkreverse-migration",
    settings: raw.settings !== undefined ? record(raw.settings, "legacy project settings") : {},
  };
  const migratedState: ProjectState = {
    schemaVersion: PROJECT_SCHEMA_VERSION,
    revision: 0,
    artifacts: {},
    occurrences: [],
  };
  await atomicWriteJson(layout.manifest, migratedManifest);
  await access(layout.state).catch(() => atomicWriteJson(layout.state, migratedState));
}

async function releaseLockFile(layout: ProjectLayout, sessionId: string): Promise<void> {
  const lock = validateLock(await readJson(layout.lock));
  if (lock.sessionId === sessionId) {
    await rm(layout.lock);
    await syncDirectory(layout.root);
  }
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readTextFileWithRetry(path)) as unknown;
  } catch (error) {
    throw new StorageError("JSON_READ_FAILED", `Cannot read JSON file: ${path}`, { cause: error });
  }
}

function validateManifest(value: unknown): ProjectManifest {
  const object = record(value, "project manifest");
  const schemaVersion = integerProperty(object, "schemaVersion", "project manifest");
  if (schemaVersion !== PROJECT_SCHEMA_VERSION) throw new StorageError("PROJECT_SCHEMA_INVALID", `Unsupported project schema: ${schemaVersion}`);
  return {
    schemaVersion,
    projectId: stringProperty(object, "projectId", "project manifest"),
    name: stringProperty(object, "name", "project manifest"),
    createdAt: stringProperty(object, "createdAt", "project manifest"),
    createdBy: stringProperty(object, "createdBy", "project manifest"),
    settings: record(object.settings ?? {}, "project settings"),
  };
}

function validateState(value: unknown): ProjectState {
  const object = record(value, "project state");
  const schemaVersion = integerProperty(object, "schemaVersion", "project state");
  if (schemaVersion !== PROJECT_SCHEMA_VERSION) throw new StorageError("PROJECT_STATE_SCHEMA_INVALID", `Unsupported state schema: ${schemaVersion}`);
  const artifacts = record(object.artifacts, "project artifacts") as Readonly<Record<string, StoredArtifact>>;
  if (!Array.isArray(object.occurrences)) throw new StorageError("PROJECT_STATE_INVALID", "Project occurrences must be an array");
  return {
    schemaVersion,
    revision: integerProperty(object, "revision", "project state"),
    artifacts,
    occurrences: object.occurrences as readonly ArtifactOccurrence[],
  };
}

function validateRun(value: unknown): AnalysisRunRecord {
  const object = record(value, "analysis run");
  const runId = stringProperty(object, "runId", "analysis run");
  assertSafeId(runId, "run ID");
  const status = stringProperty(object, "status", "analysis run") as RunStatus;
  if (!["running", "completed", "failed", "cancelled", "interrupted"].includes(status)) {
    throw new StorageError("RUN_STATUS_INVALID", `Invalid run status: ${status}`);
  }
  return object as unknown as AnalysisRunRecord;
}

function validateLock(value: unknown): ProjectLockRecord {
  const object = record(value, "project lock");
  integerProperty(object, "pid", "project lock");
  stringProperty(object, "sessionId", "project lock");
  stringProperty(object, "projectId", "project lock");
  stringProperty(object, "hostname", "project lock");
  stringProperty(object, "processStartId", "project lock");
  return object as unknown as ProjectLockRecord;
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new StorageError("JSON_SCHEMA_INVALID", `${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function stringProperty(object: Record<string, unknown>, key: string, label: string): string {
  const value = object[key];
  if (typeof value !== "string" || value.length === 0) throw new StorageError("JSON_SCHEMA_INVALID", `${label}.${key} must be a non-empty string`);
  return value;
}

function integerProperty(object: Record<string, unknown>, key: string, label: string): number {
  const value = object[key];
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new StorageError("JSON_SCHEMA_INVALID", `${label}.${key} must be a non-negative integer`);
  return value as number;
}

function assertSafeId(value: string, label: string): void {
  if (!SAFE_ID.test(value)) throw new StorageError("IDENTIFIER_INVALID", `Invalid ${label}: ${value}`);
}
