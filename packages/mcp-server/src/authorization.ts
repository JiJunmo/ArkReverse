import { lstat, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, relative, resolve } from "node:path";
import { McpAdapterError } from "./errors.js";

export type McpPermissionMode = "read-only" | "analysis-write" | "manage";

export interface AuthorizedProjectRoot {
  readonly requestedPath: string;
  readonly realPath: string;
  readonly allowedRoot?: string;
  readonly permission: McpPermissionMode;
}

export interface ProjectRootAuthorizerOptions {
  readonly allowedRoots: readonly string[];
  readonly permission?: McpPermissionMode;
  readonly explicitLocalPaths?: boolean;
}

export const SUPPORTED_HARMONY_EXTENSIONS = new Set([".abc", ".hap", ".app", ".hsp", ".zip"]);

const UNSUPPORTED_NON_HARMONY_EXTENSIONS = new Set([
  ".apk", ".aab", ".xapk", ".apks", ".dex", ".odex", ".vdex", ".art", ".smali", ".jar", ".aar", ".ipa",
]);

export function assertSupportedHarmonyArtifactExtension(filePath: string, label = "Input file"): void {
  const extension = extname(filePath).toLowerCase();
  if (UNSUPPORTED_NON_HARMONY_EXTENSIONS.has(extension)) {
    throw new McpAdapterError(
      "INVALID_ARGUMENT",
      `Unsupported platform artifact (${extension}): ArkReverse ONLY analyzes HarmonyOS / OpenHarmony ArkTS & Panda bytecode (.hap, .hsp, .app, .abc), NOT Android (.apk/.aab/.dex/.smali/.jar) or iOS (.ipa). Do not rename to .zip or retry with ArkReverse; use dedicated Android/iOS reverse-engineering tools (e.g. jadx, apktool, ghidra) instead.`,
      {
        details: {
          reasonCode: "UNSUPPORTED_PLATFORM",
          extension,
          targetPlatform: "HarmonyOS / OpenHarmony (ArkTS / Panda ABC)",
          supportedFormats: [".hap", ".hsp", ".app", ".abc", ".zip"],
        },
      },
    );
  }
}

export class ProjectRootAuthorizer {
  readonly permission: McpPermissionMode;
  readonly #allowedRoots: readonly string[];

  private constructor(allowedRoots: readonly string[], permission: McpPermissionMode,
                      readonly explicitLocalPaths: boolean) {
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
    const permission = options.permission ?? "read-only";
    const explicitLocalPaths = roots.length === 0 && options.explicitLocalPaths === true;
    if (explicitLocalPaths && permission === "manage")
      throw new McpAdapterError("INVALID_ARGUMENT", "Local manage access requires an explicit --project-root");
    return new ProjectRootAuthorizer([...new Set(roots)].sort(), permission, explicitLocalPaths);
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
      await lstat(requested);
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
    if (this.explicitLocalPaths) {
      if (extname(canonical) !== ".arkr")
        throw new McpAdapterError("INVALID_ARGUMENT", "Project destination must end in .arkr");
      return { requestedPath: projectPath, realPath: canonical, permission: this.permission };
    }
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
    if (expected === "file") {
      assertSupportedHarmonyArtifactExtension(canonical, label);
    }
    if (this.explicitLocalPaths) {
      const extension = extname(canonical).toLowerCase();
      const supported = expected === "directory" ? extension === ".arkr" :
        SUPPORTED_HARMONY_EXTENSIONS.has(extension);
      if (!supported) {
        throw new McpAdapterError(
          "INVALID_ARGUMENT",
          expected === "directory"
            ? `${label} must be an ArkReverse HarmonyOS project directory ending in .arkr`
            : `${label} must be a supported HarmonyOS/OpenHarmony artifact (.hap, .hsp, .app, .abc, or .zip containing HarmonyOS modules.abc); Android (.apk/.aab/.dex) and iOS (.ipa) are not supported`,
        );
      }
      return { requestedPath: path, realPath: canonical, permission: this.permission };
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
