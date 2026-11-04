import { ProjectCleanupService, ProjectService, trashProjectDirectory } from "@arkreverse/application";
import { resolve } from "node:path";

export async function runCleanupCommand(args: readonly string[]): Promise<number> {
  const action = args[0]; const values = new Map<string, string>();
  try {
    if (!["preview", "execute", "trash"].includes(action ?? "")) throw new Error("usage: cleanup <preview|execute|trash> --project PATH [--scope unreferenced|analysis --analysis ID] [--plan ID --digest HASH] [--confirm-project ID]");
    for (let index = 1; index < args.length; index += 2) {
      const key = args[index], value = args[index + 1];
      if (!key || !["--project", "--scope", "--analysis", "--plan", "--digest", "--confirm-project", "--trash-dir"].includes(key) ||
          !value || value.startsWith("--") || values.has(key)) throw new Error(`Invalid cleanup option: ${key}`);
      values.set(key, value);
    }
    const root = values.get("--project"); if (!root) throw new Error("cleanup requires --project");
    const project = await ProjectService.open(resolve(root));
    try {
      if (action === "trash") {
        const id = project.manifest.projectId;
        if (values.get("--confirm-project") !== id) throw new Error("trash requires --confirm-project matching the project ID");
        await project.close(); process.stdout.write(`${JSON.stringify(await trashProjectDirectory(project.root, id, values.get("--trash-dir")))}\n`);
        return 0;
      }
      const index = await project.openIndex();
      try {
        const cleanup = new ProjectCleanupService(project, index);
        const scope = values.get("--scope") ?? "unreferenced";
        if (scope !== "unreferenced" && scope !== "analysis") throw new Error("Invalid cleanup scope");
        const analysisId = values.get("--analysis");
        const result = action === "preview" ? await cleanup.preview({ scope, ...(analysisId === undefined ? {} : { analysisId }) }) :
          await cleanup.execute(values.get("--plan") ?? "", values.get("--digest") ?? "");
        process.stdout.write(`${JSON.stringify(result)}\n`); return 0;
      } finally { index.close(); }
    } finally { await project.close(); }
  } catch (error) { process.stderr.write(`arkreverse cleanup: ${error instanceof Error ? error.message : String(error)}\n`); return 2; }
}
