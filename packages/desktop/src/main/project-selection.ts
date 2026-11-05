import { access, readFile, readdir } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { inputContentIdentity, projectInputIdentities, type ProjectService } from "@arkreverse/application";

export interface AutomaticProjectPlan {
  readonly path: string;
  readonly name: string;
  readonly create: boolean;
  readonly analyze: boolean;
}

export async function firstUsableRecentProject(paths: readonly string[]): Promise<string | null> {
  for (const path of paths) if (await exists(join(path, "project.json"))) return path;
  return null;
}

/** Search existing projects before allocating a free name, including gaps left by deleted projects. */
export async function automaticProjectForImport(inputPath: string, documentsRoot: string,
  knownProjects: readonly string[] = []): Promise<AutomaticProjectPlan> {
  const input = resolve(inputPath), identity = await inputContentIdentity(input);
  const name = basename(input, extname(input)).trim() || "Analysis";
  const sibling = dirname(input), legacy = join(documentsRoot, "ArkReverse Projects");
  const candidates = new Set<string>();
  let incomplete: AutomaticProjectPlan | null = null;
  for (const directory of [sibling, legacy]) {
    try {
      for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a,b) => a.name.localeCompare(b.name)))
        if (entry.isDirectory() && entry.name.endsWith(".arkr")) candidates.add(join(directory, entry.name));
    } catch (error) { if (!["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error; }
  }
  for (const path of knownProjects) candidates.add(resolve(path));
  for (const path of candidates) {
    try {
      const state = JSON.parse(await readFile(join(path, "state.json"), "utf8")) as Awaited<ReturnType<ProjectService["state"]>>;
      const identities = projectInputIdentities(state);
      const manifest = JSON.parse(await readFile(join(path, "project.json"), "utf8"));
      const same = identities.length === 1 ? identities[0] === identity : identities.length === 0 &&
        state.occurrences.length === 0 && manifest.settings?.initialInputIdentity === identity;
      if (!same) continue;
      let prepared = false;
      try {
        const context = JSON.parse(await readFile(join(path, ".arkreverse/headless-context.json"), "utf8"));
        prepared = context.projectId === manifest.projectId && Array.isArray(context.artifacts) && context.artifacts.length > 0;
        if (prepared) for (const artifact of context.artifacts) {
          for (const key of [artifact.abcArtifactId, artifact.catalogArtifactId, artifact.recoveryContextArtifactId]) {
            if (typeof key !== "string" || !/^sha256:[a-f0-9]{64}$/.test(key) || !state.artifacts[key as keyof typeof state.artifacts]) {
              prepared = false; break;
            }
            await access(join(path, "objects", "sha256", key.slice(7, 9), key.slice(7)));
          }
        }
      } catch { prepared = false; /* Failed or incomplete projects still need preparation. */ }
      const plan = { path, name: manifest.name ?? basename(path, ".arkr"), create: false, analyze: !prepared };
      if (prepared) return plan;
      incomplete ??= plan;
    } catch { /* A historical input path alone cannot prove content equality. */ }
  }
  if (incomplete !== null) return incomplete;
  for (let suffix = 0; suffix < 10_000; suffix++) {
    const candidateName = suffix === 0 ? name : `${name}-${suffix + 1}`;
    const path = join(sibling, `${candidateName}.arkr`);
    if (!await exists(path)) return { path, name: candidateName, create: true, analyze: true };
  }
  throw new Error(`无法为 ${name} 分配项目目录`);
}

async function exists(path: string): Promise<boolean> {
  try { await access(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}
