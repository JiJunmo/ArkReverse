import { HeadlessProjectSession, type HeadlessProjectSummary } from "@arkreverse/application";
import type { ProjectRootAuthorizer } from "./authorization.js";
import { McpAdapterError } from "./errors.js";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

export class McpProjectRegistry {
  readonly #byId = new Map<string, HeadlessProjectSession>();
  readonly #idByRoot = new Map<string, string>();
  readonly #opening = new Map<string, Promise<HeadlessProjectSummary>>();
  private closing = false;

  constructor(private readonly authorizer: ProjectRootAuthorizer,
              private readonly workerPath?: string) {}

  get rawWorkerPath(): string | undefined { return this.workerPath; }
  has(projectId: string): boolean { return this.#byId.has(projectId); }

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
    if (existingId !== undefined) return this.require(existingId).summary;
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
    return session.summary;
  }

  require(projectId: string): HeadlessProjectSession {
    const session = this.#byId.get(projectId);
    if (session === undefined) {
      throw new McpAdapterError("NOT_FOUND", `Project is not open in this MCP service: ${projectId}`);
    }
    return session;
  }

  summaries(): readonly HeadlessProjectSummary[] {
    return [...this.#byId.values()].map(session => session.summary)
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  async listAvailable() {
    const rows = new Map<string, { projectId: string; name: string; path: string; open: boolean }>();
    const visit = async (path: string, depth: number): Promise<void> => {
      if (rows.size >= 500) return;
      try {
        const authorized = await this.authorizer.authorizeExistingProject(path);
        const manifest = JSON.parse(await readFile(join(authorized.realPath, "project.json"), "utf8"));
        if (typeof manifest.projectId === "string" && typeof manifest.name === "string") {
          rows.set(manifest.projectId, { projectId: manifest.projectId, name: manifest.name,
            path: authorized.realPath, open: this.#byId.has(manifest.projectId) }); return;
        }
      } catch { /* A directory without a valid authorized project is not a project. */ }
      if (depth === 0) return;
      try { for (const entry of await readdir(path, { withFileTypes: true })) {
        if (rows.size >= 500) break;
        if (entry.isDirectory() && !entry.name.startsWith(".")) await visit(join(path, entry.name), depth - 1);
      } } catch { /* Unavailable roots are reported by server configuration. */ }
    };
    for (const root of this.authorizer.allowedRoots) await visit(root, 2);
    for (const [path, id] of this.#idByRoot) {
      const session = this.#byId.get(id)!; rows.set(id, { projectId: id, name: session.summary.name, path, open: true });
    }
    return { items: [...rows.values()].sort((a, b) => a.name.localeCompare(b.name)),
      limit: 500, scope: this.authorizer.explicitLocalPaths ? "open-projects" : "configured-roots-depth-2",
      scopeComplete: this.authorizer.explicitLocalPaths };
  }

  async closeProject(projectId: string): Promise<void> {
    const session = this.require(projectId);
    this.#byId.delete(projectId); this.#idByRoot.delete(session.project.root);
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
