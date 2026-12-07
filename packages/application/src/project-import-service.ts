import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { basename, extname, resolve } from "node:path";
import type { ProjectState, Sha256Hash } from "@arkreverse/storage";
import type { ProjectService } from "./project-service.js";

export class ProjectImportError extends Error {
  constructor(readonly code: "INPUT_REVISION_REQUIRED" | "LEGACY_MIXED_PROJECT" | "IMPORT_BUSY", message: string) {
    super(message);
  }
}

const INPUT_EXTENSIONS = new Set([".abc", ".hap", ".app", ".hsp", ".zip"]);

/** Top-level input identity is content based; catalogs and nested ABCs are not independent apps. */
export function projectInputIdentities(state: ProjectState): readonly Sha256Hash[] {
  return [...new Set(state.occurrences.filter(item => item.parentOccurrenceId === undefined &&
    !item.sourcePath.startsWith("arkreverse:") && INPUT_EXTENSIONS.has(extname(item.sourcePath).toLowerCase()))
    .map(item => item.artifactId))].sort();
}

export async function inputContentIdentity(path: string, signal?: AbortSignal): Promise<Sha256Hash> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, signal === undefined ? {} : { signal })) hash.update(chunk);
  return `sha256:${hash.digest("hex")}`;
}

export interface ProjectImportInspectOptions {
  readonly allowAppend?: boolean;
}

export class ProjectImportService {
  constructor(private readonly project: ProjectService) {}

  async inspect(inputPath: string, signal?: AbortSignal, options: ProjectImportInspectOptions = {}) {
    const inputIdentity = await inputContentIdentity(inputPath, signal);
    const existing = projectInputIdentities(await this.project.state());
    const decision = options.allowAppend === true
      ? (existing.length === 0 ? "new" : existing.includes(inputIdentity) ? "same-input" : "append")
      : (existing.length > 1 ? "legacy-mixed" : existing.length === 0 ? "new" :
        existing[0] === inputIdentity ? "same-input" : "new-project-required");
    return { inputPath: resolve(inputPath), inputName: basename(inputPath), inputIdentity, existing, decision } as const;
  }

  async assertInput(inputPath: string, signal?: AbortSignal, options: ProjectImportInspectOptions = {}) {
    const plan = await this.inspect(inputPath, signal, options);
    if (plan.decision === "legacy-mixed") throw new ProjectImportError("LEGACY_MIXED_PROJECT",
      "旧项目包含多个顶层应用，仅允许只读浏览；请为应用建立独立项目，原项目不会被拆分或删除。");
    if (plan.decision === "new-project-required") throw new ProjectImportError("INPUT_REVISION_REQUIRED",
      "输入内容与项目已绑定的应用不同。请创建新项目；同路径更新也不能覆盖已有分析和批注。");
    return plan;
  }
}
