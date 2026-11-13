import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { HeadlessProjectSession } from '../packages/application/dist/src/index.js';

const [projectPath, baselinePath, outputPath, outputDirectory, workerPath = 'build/dev/native/arkr-raw-inspect'] = process.argv.slice(2);
if (!projectPath || !baselinePath || !outputPath || !outputDirectory)
  throw new Error('Usage: capture-bindings-production.mjs <project.arkr> <baseline.json> <report.json> <output-directory> [worker]');
const sha = value => createHash('sha256').update(value).digest('hex');
const bytes = await readFile(baselinePath), baseline = JSON.parse(bytes);
const session = await HeadlessProjectSession.open(projectPath, { readOnly: true, workerPath });
await mkdir(outputDirectory, { recursive: true });
const records = [];
try {
  for (const record of baseline.records) {
    const seed = await readFile(record.inputFile);
    assert.equal(sha(seed), record.seedSha256);
    const previous = JSON.parse(seed).raw;
    const unit = session.sourceUnits().find(unit => unit.sourceUnitKey === record.sourceUnitKey);
    assert.ok(unit, record.label + ': original source unit is missing');
    const readable = await session.getSource({ sourceUnitKey: unit.sourceUnitKey });
    const low = await session.getSource({ sourceUnitKey: unit.sourceUnitKey, mode: 'low-level-js' });
    assert.equal(readable.view.syntax, 'valid');
    assert.equal(readable.view.coverage.counts.generated, record.functions);
    assert.deepEqual(readable.view.functions.map(fn => fn.entityKey).sort(),
      previous.functions.map(fn => fn.rawFunctionEntityKey).sort());
    const before = pcCoverage(previous), after = pcCoverage(low.result);
    for (const [key, ranges] of before) for (const [start, end] of ranges)
      assert.ok(after.get(key)?.some(([a, b]) => a <= start && b >= end), record.label + ': lost original PC coverage');
    const regions = readable.view.origins.filter(origin => origin.precision === 'region');
    assert.ok(regions.length > 0, record.label + ': missing readable regional mappings');
    const item = { label: record.label, sourceUnitKey: unit.sourceUnitKey, sourceId: readable.view.sourceId,
      characters: readable.view.text.length, definedLexical: (readable.view.text.match(/\b__ark_definedLexical\b/g) ?? []).length,
      syntax: readable.view.syntax, coverage: readable.view.coverage.counts,
      generation: readable.result.generation, regionalMappings: regions.length, lowPcCoveragePreserved: true,
      lowLevelUnchanged: low.view.text === await readFile(record.inputFile.replace('.input.json', '.low.js'), 'utf8'),
      sha256: sha(readable.view.text), diagnosticCodes: [...new Set(readable.view.diagnostics.map(item => item.code))] };
    records.push(item); console.log(JSON.stringify(item));
    await writeFile(join(outputDirectory, record.label + '.js'), readable.view.text);
  }
  await writeFile(outputPath, JSON.stringify({ schemaVersion: 1, kind: 'bindings-production-view-check',
    implementation: 'R3-R4 working tree', baseline: { path: baselinePath, sha256: sha(bytes) }, records }, null, 2) + '\n');
} finally { await session.close(); }

function pcCoverage(result) {
  const byFunction = new Map();
  for (const origin of result.origins ?? []) for (const range of origin.pcRanges) {
    const list = byFunction.get(origin.functionEntityKey) ?? [];
    list.push([BigInt(range.startPc), BigInt(range.endPcExclusive)]); byFunction.set(origin.functionEntityKey, list);
  }
  for (const [key, ranges] of byFunction) {
    ranges.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    const merged = [];
    for (const [start, end] of ranges) {
      const last = merged.at(-1);
      if (last && start <= last[1]) last[1] = last[1] > end ? last[1] : end;
      else merged.push([start, end]);
    }
    byFunction.set(key, merged);
  }
  return byFunction;
}
