import { HeadlessProjectSession, type HeadlessProjectSummary } from "@arkreverse/application";
import type { ProjectRootAuthorizer } from "./authorization.js";
import { McpAdapterError } from "./errors.js";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";

export class McpProjectRegistry {
  readonly #byId = new Map<string, HeadlessProjectSession>();
  readonly #idByRoot = new Map<string, string>();
  readonly #rememberedPaths = new Map<string, string>();
  readonly #explicitlyClosed = new Set<string>();
  readonly #opening = new Map<string, Promise<HeadlessProjectSummary>>();
  private closing = false;

  constructor(private readonly authorizer: ProjectRootAuthorizer,
              private readonly workerPath?: string,
              private readonly stateFile?: string) {}

  get rawWorkerPath(): string | undefined { return this.workerPath; }
  has(projectId: string): boolean { return this.#byId.has(projectId); }
  isExplicitlyClosed(projectId: string): boolean { return this.#explicitlyClosed.has(projectId); }
  rememberedPath(projectId: string): string | undefined { return this.#rememberedPaths.get(projectId); }

  async initialize(): Promise<void> {
    if (this.stateFile === undefined) return;
    try {
      const parsed = JSON.parse(await readFile(this.stateFile, "utf8")) as { projects?: Record<string, string> };
      if (parsed.projects && typeof parsed.projects === "object") {
        for (const [id, path] of Object.entries(parsed.projects)) {
          if (typeof id === "string" && typeof path === "string" && isAbsolute(path)) {
            this.#rememberedPaths.set(id, path);
          }
        }
      }
    } catch { /* Best-effort persistence cache; missing or inaccessible state file is ignored. */ }
  }

  private async persistRememberedPaths(): Promise<void> {
    if (this.stateFile === undefined) return;
    try {
      await mkdir(dirname(this.stateFile), { recursive: true, mode: 0o700 });
      const entries = [...this.#rememberedPaths.entries()].slice(-128);
      const partial = `${this.stateFile}.${process.pid}.${Date.now()}.partial`;
      try {
        await writeFile(partial, JSON.stringify({ schemaVersion: 1, projects: Object.fromEntries(entries) }), { mode: 0o600 });
        await rename(partial, this.stateFile);
      } finally {
        await rm(partial, { force: true }).catch(() => undefined);
      }
    } catch { /* Best-effort cache write; sandboxed or read-only home directory does not fail tool calls. */ }
  }

  async open(projectPath: string): Promise<HeadlessProjectSummary> {
    if (this.closing) throw new McpAdapterError("CONFLICT", "Service is closing");
    const authorized = await this.authorizer.authorizeExistingProject(projectPath, "read-only");
    if (this.closing) throw new McpAdapterError("CONFLICT", "Service is closing");
    const pending = this.#opening.get(authorized.realPath); if (pending !== undefined) return pending;
    const opening = this.openAuthorized(authorized.realPath);
    this.#opening.set(authorized.realPath, opening);
    try { return await opening; } finally { this.#opening.delete(authorized.realPath); }
  }

  private async openAuthorized(path: string): Promise<HeadlessProjectSummary> {
    const authorized = { realPath: path };
    const existingId = this.#idByRoot.get(authorized.realPath);
    if (existingId !== undefined) {
      this.#explicitlyClosed.delete(existingId);
      return this.require(existingId).summary;
    }
    const session = await HeadlessProjectSession.open(authorized.realPath, {
      readOnly: this.authorizer.permission === "read-only",
      ...(this.workerPath === undefined ? {} : { workerPath: this.workerPath }),
    });
    const projectId = session.summary.projectId;
    const existing = this.#byId.get(projectId);
    if (existing !== undefined) {
      await session.close();
      throw new McpAdapterError("CONFLICT", `Project identity is already open from another root: ${projectId}`);
    }
    this.#byId.set(projectId, session);
    this.#idByRoot.set(authorized.realPath, projectId);
    this.#rememberedPaths.delete(projectId);
    this.#rememberedPaths.set(projectId, authorized.realPath);
    this.#explicitlyClosed.delete(projectId);
    await this.persistRememberedPaths();
    return session.summary;
  }

  require(projectId: string): HeadlessProjectSession {
    const session = this.#byId.get(projectId);
    if (session === undefined) {
      throw new McpAdapterError("PROJECT_CLOSED", `Project is not open in this MCP service: ${projectId}`, {
        retryable: true,
        details: {
          projectId,
          reasonCode: "PROJECT_CLOSED",
          hint: "Call arkreverse_project_open({ projectPath }) or pass projectPath directly on the tool call to reopen.",
        },
      });
    }
    return session;
  }

  summaries(): readonly HeadlessProjectSummary[] {
    return [...this.#byId.values()].map(session => session.summary)
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  async listAvailable(extraRoots?: readonly string[]) {
    const rows = new Map<string, { projectId: string; name: string; path: string; open: boolean }>();
    const visit = async (path: string, depth: number): Promise<void> => {
      if (rows.size >= 500) return;
      try {
        const authorized = await this.authorizer.authorizeExistingProject(path);
        const manifest = JSON.parse(await readFile(join(authorized.realPath, "project.json"), "utf8"));
        if (typeof manifest.projectId === "string" && typeof manifest.name === "string") {
          rows.set(manifest.projectId, { projectId: manifest.projectId, name: manifest.name,
            path: authorized.realPath, open: this.#byId.has(manifest.projectId) });
          this.#rememberedPaths.set(manifest.projectId, authorized.realPath);
          return;
        }
      } catch { /* A directory without a valid authorized project is not a project. */ }
      if (depth === 0) return;
      try { for (const entry of await readdir(path, { withFileTypes: true })) {
        if (rows.size >= 500) break;
        if (entry.isDirectory() && !entry.name.startsWith(".")) await visit(join(path, entry.name), depth - 1);
      } } catch { /* Unavailable roots are reported by server configuration. */ }
    };
    const scanRoots = [...this.authorizer.allowedRoots];
    for (const extra of extraRoots ?? []) {
      if (!isAbsolute(extra)) throw new McpAdapterError("INVALID_ARGUMENT", `Scan root must be an absolute path: ${extra}`);
      const resolvedExtra = resolve(extra);
      if (!this.authorizer.explicitLocalPaths) {
        const allowed = this.authorizer.allowedRoots.some(root =>
          resolvedExtra === root || resolvedExtra.startsWith(root.endsWith("/") ? root : `${root}/`));
        if (!allowed) {
          throw new McpAdapterError("PERMISSION_DENIED", `Scan root is outside configured project roots: ${extra}`, {
            details: { path: resolvedExtra },
          });
        }
      }
      scanRoots.push(resolvedExtra);
    }
    for (const root of [...new Set(scanRoots)]) await visit(root, 2);
    for (const [id, path] of this.#rememberedPaths) {
      if (rows.has(id) || this.#byId.has(id)) continue;
      await visit(path, 0);
    }
    for (const [path, id] of this.#idByRoot) {
      const session = this.#byId.get(id)!; rows.set(id, { projectId: id, name: session.summary.name, path, open: true });
    }
    const usedScanRoots = scanRoots.length > 0;
    return { items: [...rows.values()].sort((a, b) => a.name.localeCompare(b.name)),
      limit: 500,
      scope: usedScanRoots ? "configured-roots-depth-2" : "open-projects",
      scopeComplete: this.authorizer.explicitLocalPaths && !usedScanRoots };
  }

  async closeProject(projectId: string, markExplicit = true): Promise<void> {
    const session = this.require(projectId);
    this.#byId.delete(projectId); this.#idByRoot.delete(session.project.root);
    if (markExplicit) this.#explicitlyClosed.add(projectId);
    await session.close();
  }

  async close(): Promise<void> {
    this.closing = true;
    await Promise.allSettled([...this.#opening.values()]);
    const sessions = [...this.#byId.values()];
    this.#byId.clear();
    this.#idByRoot.clear();
    await Promise.allSettled(sessions.map(session => session.close()));
  }
}
