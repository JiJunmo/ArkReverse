import { realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { McpAdapterError } from "./errors.js";

export type McpPermissionMode = "read-only" | "analysis-write" | "manage";

export interface AuthorizedProjectRoot {
  readonly requestedPath: string;
  readonly realPath: string;
  readonly allowedRoot: string;
  readonly permission: McpPermissionMode;
}

export interface ProjectRootAuthorizerOptions {
  readonly allowedRoots: readonly string[];
  readonly permission?: McpPermissionMode;
}

export class ProjectRootAuthorizer {
  readonly permission: McpPermissionMode;
  readonly #allowedRoots: readonly string[];

  private constructor(allowedRoots: readonly string[], permission: McpPermissionMode) {
    this.#allowedRoots = allowedRoots;
    this.permission = permission;
  }

  static async create(options: ProjectRootAuthorizerOptions): Promise<ProjectRootAuthorizer> {
    const roots = await Promise.all(options.allowedRoots.map(async root => {
      if (!isAbsolute(root)) {
        throw new McpAdapterError("INVALID_ARGUMENT", `Allowed project root must be absolute: ${root}`);
      }
      try {
        const rootStat = await stat(root);
        if (!rootStat.isDirectory()) {
          throw new McpAdapterError("INVALID_ARGUMENT", `Allowed project root is not a directory: ${root}`);
        }
        return await realpath(root);
      } catch (error) {
        if (error instanceof McpAdapterError) throw error;
        throw new McpAdapterError("INVALID_ARGUMENT", `Allowed project root cannot be resolved: ${root}`, {
          cause: error,
        });
      }
    }));
    return new ProjectRootAuthorizer([...new Set(roots)].sort(), options.permission ?? "read-only");
  }

  get allowedRoots(): readonly string[] {
    return this.#allowedRoots;
  }

  async authorizeExistingProject(projectPath: string, required: McpPermissionMode = "read-only"):
  Promise<AuthorizedProjectRoot> {
    return this.authorizeExistingPath(projectPath, "directory", required, "Project");
  }

  async authorizeExistingFile(path: string, required: McpPermissionMode = "read-only"):
  Promise<AuthorizedProjectRoot> {
    return this.authorizeExistingPath(path, "file", required, "Input file");
  }

  async authorizeCreatableProject(projectPath: string, required: McpPermissionMode = "analysis-write"):
  Promise<AuthorizedProjectRoot> {
    this.assertPermission(required);
    if (!isAbsolute(projectPath)) {
      throw new McpAdapterError("INVALID_ARGUMENT", "Project path must be absolute");
    }
    const requested = resolve(projectPath);
    try {
      await stat(requested);
      throw new McpAdapterError("CONFLICT", `Project destination already exists: ${projectPath}`);
    } catch (error) {
      if (error instanceof McpAdapterError) throw error;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new McpAdapterError("INVALID_ARGUMENT", `Project destination cannot be checked: ${projectPath}`,
          { cause: error });
      }
    }
    let canonicalParent: string;
    try { canonicalParent = await realpath(dirname(requested)); }
    catch (error) {
      throw new McpAdapterError("NOT_FOUND", `Project parent directory cannot be resolved: ${dirname(requested)}`,
        { cause: error });
    }
    const canonical = resolve(canonicalParent, basename(requested));
    const allowedRoot = this.#allowedRoots.find(root => isContainedPath(root, canonical));
    if (allowedRoot === undefined) {
      throw new McpAdapterError("PERMISSION_DENIED", "Project destination is outside the configured project roots",
        { details: { projectPath: canonical } });
    }
    return { requestedPath: projectPath, realPath: canonical, allowedRoot, permission: this.permission };
  }

  private async authorizeExistingPath(path: string, expected: "file" | "directory", required: McpPermissionMode,
                                      label: string): Promise<AuthorizedProjectRoot> {
    this.assertPermission(required);
    if (!isAbsolute(path)) throw new McpAdapterError("INVALID_ARGUMENT", `${label} path must be absolute`);
    let canonical: string;
    try {
      const valueStat = await stat(path);
      if (expected === "directory" ? !valueStat.isDirectory() : !valueStat.isFile()) {
        throw new McpAdapterError("INVALID_ARGUMENT", `${label} path is not a ${expected}: ${path}`);
      }
      canonical = await realpath(path);
    } catch (error) {
      if (error instanceof McpAdapterError) throw error;
      throw new McpAdapterError("NOT_FOUND", `${label} path cannot be resolved: ${path}`, { cause: error });
    }
    const allowedRoot = this.#allowedRoots.find(root => isContainedPath(root, canonical));
    if (allowedRoot === undefined) {
      throw new McpAdapterError("PERMISSION_DENIED", `${label} is outside the configured project roots`, {
        details: { path: canonical },
      });
    }
    return { requestedPath: path, realPath: canonical, allowedRoot, permission: this.permission };
  }

  assertPermission(required: McpPermissionMode): void {
    if (permissionRank(this.permission) < permissionRank(required)) {
      throw new McpAdapterError("PERMISSION_DENIED", `Operation requires ${required} permission`, {
        details: { configuredPermission: this.permission, requiredPermission: required },
      });
    }
  }
}

function permissionRank(permission: McpPermissionMode): number {
  return permission === "read-only" ? 0 : permission === "analysis-write" ? 1 : 2;
}

function isContainedPath(parent: string, candidate: string): boolean {
  const pathFromParent = relative(resolve(parent), resolve(candidate));
  return pathFromParent === "" || (!pathFromParent.startsWith("..") && !isAbsolute(pathFromParent));
}
