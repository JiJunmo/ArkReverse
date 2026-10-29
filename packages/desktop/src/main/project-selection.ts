import { access } from "node:fs/promises";
import { basename, extname, join } from "node:path";

export interface AutomaticProjectPlan {
  readonly path: string;
  readonly name: string;
  readonly create: boolean;
}

export async function firstUsableRecentProject(paths: readonly string[]): Promise<string | null> {
  for (const path of paths) {
    if (await exists(join(path, "project.json"))) return path;
  }
  return null;
}

export async function automaticProjectForImport(inputPath: string, documentsRoot: string): Promise<AutomaticProjectPlan> {
  const rawName = basename(inputPath, extname(inputPath)).trim();
  const name = rawName.length > 0 ? rawName : "Analysis";
  const projectsRoot = join(documentsRoot, "ArkReverse Projects");
  for (let suffix = 0; suffix < 10_000; suffix++) {
    const candidateName = suffix === 0 ? name : `${name}-${suffix + 1}`;
    const path = join(projectsRoot, `${candidateName}.arkr`);
    if (await exists(join(path, "project.json"))) return { path, name: candidateName, create: false };
    if (!await exists(path)) return { path, name: candidateName, create: true };
  }
  throw new Error(`无法为 ${name} 分配项目目录`);
}

async function exists(path: string): Promise<boolean> {
  try { await access(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
