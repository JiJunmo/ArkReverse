import { HeadlessProjectSession, type HeadlessProjectSummary } from "@arkreverse/application";
import type { ProjectRootAuthorizer } from "./authorization.js";
import { McpAdapterError } from "./errors.js";

export class McpProjectRegistry {
  readonly #byId = new Map<string, HeadlessProjectSession>();
  readonly #idByRoot = new Map<string, string>();

  constructor(private readonly authorizer: ProjectRootAuthorizer,
              private readonly workerPath?: string) {}

  get rawWorkerPath(): string | undefined { return this.workerPath; }

  async open(projectPath: string): Promise<HeadlessProjectSummary> {
    const authorized = await this.authorizer.authorizeExistingProject(projectPath, "read-only");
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
      throw new McpAdapterError("NOT_FOUND", `Project is not open in this MCP connection: ${projectId}`);
    }
    return session;
  }

  summaries(): readonly HeadlessProjectSummary[] {
    return [...this.#byId.values()].map(session => session.summary)
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  async close(): Promise<void> {
    const sessions = [...this.#byId.values()];
    this.#byId.clear();
    this.#idByRoot.clear();
    await Promise.allSettled(sessions.map(session => session.close()));
  }
}
