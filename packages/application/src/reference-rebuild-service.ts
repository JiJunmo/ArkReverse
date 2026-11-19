import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ArtifactOccurrence } from '@arkreverse/storage';
import type { ProjectService } from './project-service.js';
import type { HeadlessProjectContextV1 } from './headless-application-service.js';
import { LightweightProjectPreparationService, type LightweightProjectPreparationProgress } from './lightweight-project-preparation-service.js';

/** Rebuild from the immutable imported package, including refreshed linking facts.
 * Does not require the original file to remain on disk, and retains entity-key annotations. */
export async function rebuildProjectReferenceIndex(project: ProjectService, options: {
  readonly workerPath: string;
  readonly signal?: AbortSignal;
}, onProgress?: (progress: LightweightProjectPreparationProgress) => void) {
  if (project.readOnly) throw new Error('PROJECT_READ_ONLY: Reindex requires a writable project');
  const context = JSON.parse(await readFile(join(project.root, '.arkreverse/headless-context.json'), 'utf8')) as HeadlessProjectContextV1;
  if (context.projectId !== project.manifest.projectId || !context.artifacts?.length)
    throw new Error('Invalid headless context for reference rebuild');
  const state = await project.state(), occurrences = new Map(state.occurrences.map(item => [item.occurrenceId, item]));
  const rootOf = (item: ArtifactOccurrence): ArtifactOccurrence => {
    const seen = new Set<string>();
    while (item.parentOccurrenceId) {
      if (seen.has(item.occurrenceId)) throw new Error('Import occurrence ancestry is cyclic');
      seen.add(item.occurrenceId);
      const parent = occurrences.get(item.parentOccurrenceId);
      if (!parent) throw new Error('Imported package ancestry is missing');
      item = parent;
    }
    return item;
  };
  const roots = context.artifacts.map(artifact => new Map(state.occurrences.filter(item => item.artifactId === artifact.abcArtifactId)
    .map(item => { const root = rootOf(item); return [root.artifactId, root] as const; })));
  const candidates = [...roots[0]!.values()].filter(root => roots.every(values => values.has(root.artifactId)));
  if (candidates.length !== 1) throw new Error('REINDEX_INPUT_AMBIGUOUS: Cannot identify one stored package for all active ABC artifacts');
  const source = candidates[0]!;
  return new LightweightProjectPreparationService(project).prepare({ inputPath: source.sourcePath,
    inputArtifactId: source.artifactId, recordedInputPath: source.sourcePath, inputSourcePath: source.sourcePath,
    workerPath: options.workerPath, ...(options.signal === undefined ? {} : { signal: options.signal }) }, onProgress);
}
