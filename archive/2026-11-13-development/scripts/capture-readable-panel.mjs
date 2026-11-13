import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DecompilerSessionService } from '../packages/application/dist/src/index.js';
import { canonicalHash } from '../packages/sir/dist/src/index.js';
import { sourceUnitFile } from '../packages/source/dist/src/index.js';

const [baselinePath, abcDirectory, outputDirectory, workerPath = 'build/dev/native/arkr-raw-inspect'] = process.argv.slice(2);
if (!baselinePath || !abcDirectory || !outputDirectory)
  throw new Error('Usage: capture-readable-panel.mjs <baseline.json> <abc-directory> <output-directory> [worker]');

const baseline = JSON.parse(await readFile(baselinePath, 'utf8'));
await mkdir(outputDirectory, { recursive: true });
const verified = new Map();
const decompiler = new DecompilerSessionService();
for (const record of baseline.records) {
  const previous = await readFile(record.inputFile);
  const hash = createHash('sha256').update(previous).digest('hex');
  assert.equal(hash, record.inputSha256, `Changed catalog seed: ${record.label}`);
  const { unit, raw: prior } = JSON.parse(previous);
  const abcPath = join(abcDirectory, `${record.label.split('-')[0]}.abc`);
  if (!verified.has(abcPath)) {
    const digest = createHash('sha256');
    for await (const chunk of createReadStream(abcPath)) digest.update(chunk);
    verified.set(abcPath, `sha256:${digest.digest('hex')}`);
  }
  assert.equal(verified.get(abcPath), record.inputArtifact, `Changed ABC: ${record.label}`);
  const catalog = { schemaVersion: 1, kind: 'source-unit-catalog', catalogId: canonicalHash({ unit }),
    artifactId: record.inputArtifact, rawSnapshotId: prior.rawSnapshotId, recoveryContextId: null,
    status: 'complete', enumerationComplete: true,
    counts: { rawRecords: unit.originalRecordEntityIds.length, sourceUnits: 1, classes: unit.classes.length,
      functions: unit.functionCount, assignedFunctions: unit.functionCount }, units: [unit] };
  const stageTimingsMs = {};
  let stage = 'setup', started = performance.now();
  const finishStage = next => {
    const now = performance.now();
    stageTimingsMs[stage] = (stageTimingsMs[stage] ?? 0) + now - started;
    stage = next;
    started = now;
  };
  const raw = await decompiler.decompileSourceUnit({ abcPath, catalog, sourceUnitKey: unit.sourceUnitKey, workerPath },
    progress => finishStage(progress.stage));
  finishStage('complete');
  const file = { ...sourceUnitFile(unit), ...raw.moduleBindings };
  await writeFile(join(outputDirectory, `${record.label}.input.json`), JSON.stringify({ unit, file, raw, stageTimingsMs }));
  console.log(JSON.stringify({ label: record.label, coverage: raw.coverage, durationMs: raw.metrics.durationMs, stageTimingsMs }));
}
