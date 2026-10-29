import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { ProjectService } from "../packages/application/dist/src/index.js";

const input = process.argv[2];
if (input === undefined) {
  process.stderr.write("Usage: node scripts/validate-project-storage.mjs <input-file>\n");
  process.exit(2);
}

const temporary = await mkdtemp(join(tmpdir(), "arkreverse-real-project-"));
const projectPath = join(temporary, `${basename(input)}.arkr`);
const startedAt = performance.now();
try {
  const service = await ProjectService.create(projectPath, { name: `Validation ${basename(input)}` });
  const first = await service.importFile(input);
  const second = await service.importFile(input, { sourcePath: `${input}#duplicate-occurrence` });
  const state = await service.state();
  await service.artifacts.verify(first.artifact);
  const objectDirectory = service.artifacts.objectPath(first.artifact.objectHash);
  const objectDetails = await stat(objectDirectory);
  const objectFiles = await countFiles(join(projectPath, "objects"));
  await service.close();
  process.stdout.write(`${JSON.stringify({
    input,
    byteSize: objectDetails.size,
    artifactId: first.artifact.artifactId,
    duplicateArtifactId: second.artifact.artifactId,
    deduplicated: second.deduplicated,
    artifactRecords: Object.keys(state.artifacts).length,
    occurrences: state.occurrences.length,
    objectFiles,
    elapsedMs: Math.round(performance.now() - startedAt),
  }, null, 2)}\n`);
} finally {
  await rm(temporary, { recursive: true, force: true });
}

async function countFiles(directory) {
  let total = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    total += entry.isDirectory() ? await countFiles(join(directory, entry.name)) : entry.isFile() ? 1 : 0;
  }
  return total;
}
