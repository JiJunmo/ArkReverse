import { access, readFile, readdir } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { inputContentIdentity, projectInputIdentities } from "@arkreverse/application";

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
    if (await exists(join(path, "project.json"))) {
      if (await projectContainsInput(path, inputPath)) return { path, name: candidateName, create: false };
      continue;
    }
    if (!await exists(path)) return { path, name: candidateName, create: true };
  }
  throw new Error(`无法为 ${name} 分配项目目录`);
}

async function projectContainsInput(projectRoot: string, inputPath: string): Promise<boolean> {
  try {
    const state = JSON.parse(await readFile(join(projectRoot, "state.json"), "utf8"));
    const identities = projectInputIdentities(state);
    if (identities.length === 1) return identities[0] === await inputContentIdentity(inputPath);
    if (identities.length > 1 || state.occurrences.length > 0) return false;
  } catch (error) {
    // Historical path-only records cannot prove content equality. Allocate a new project instead.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
    return false;
  }
  const expected = resolve(inputPath);
  try {
    const manifest = JSON.parse(await readFile(join(projectRoot, "project.json"), "utf8")) as {
      readonly settings?: { readonly initialInputPath?: unknown };
    };
    if (typeof manifest.settings?.initialInputPath === "string" && resolve(manifest.settings.initialInputPath) === expected)
      return true;
  } catch { return false; }
  for (const directory of ["runs", "analyses"] as const) {
    for (const entry of await safeReadDirectory(join(projectRoot, directory))) {
      if (directory === "runs" && entry.isFile() && entry.name.endsWith(".json")) {
        try {
          const run = JSON.parse(await readFile(join(projectRoot, directory, entry.name), "utf8")) as {
            readonly config?: { readonly inputPath?: unknown };
          };
          if (typeof run.config?.inputPath === "string" && resolve(run.config.inputPath) === expected) return true;
        } catch { /* Ignore invalid historical records when selecting a safe project target. */ }
      }
      if (directory === "analyses" && entry.isDirectory()) {
        try {
          const pipeline = JSON.parse(await readFile(join(projectRoot, directory, entry.name, "pipeline.json"), "utf8")) as {
            readonly root?: { readonly sourcePath?: unknown };
          };
          if (typeof pipeline.root?.sourcePath === "string" && resolve(pipeline.root.sourcePath) === expected) return true;
        } catch { /* Ignore incomplete historical analyses. */ }
      }
    }
  }
  return false;
}

async function safeReadDirectory(path: string) {
  try { return await readdir(path, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}

async function exists(path: string): Promise<boolean> {
  try { await access(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
