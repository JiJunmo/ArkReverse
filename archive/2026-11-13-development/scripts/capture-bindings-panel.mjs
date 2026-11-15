import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DecompilerSessionService } from '../packages/application/dist/src/index.js';
import { canonicalHash } from '../packages/sir/dist/src/index.js';
import { readableMetrics } from './lib/readable-metrics.mjs';

const [abcDirectory, outputPath, sourcesDirectory, workerPath = 'build/dev/native/arkr-raw-inspect', stage = 'R0-R2'] = process.argv.slice(2);
if (!abcDirectory || !outputPath || !sourcesDirectory)
  throw new Error('Usage: capture-bindings-panel.mjs <abc-directory> <report.json> <sources-directory> [worker] [stage]');
if (/^D\d/.test(stage)) throw new Error('This is a historical frozen-seed panel. D0+ uses capture-recovery-d0.mjs with native production catalogs.');

// These manifests pin private local inputs; the inputs and generated source stay ignored.
const manifests = ['benchmarks/baselines/2026-11-06-readable-m0.json',
  'benchmarks/baselines/2026-11-11-bindings-r0.json'];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const verified = new Map(), records = [], inputs = [];
await mkdir(sourcesDirectory, { recursive: true });
const decompiler = new DecompilerSessionService();
const r2 = stage === 'R3-R4' ? JSON.parse(await readFile('benchmarks/baselines/2026-11-11-bindings-r2.json', 'utf8')) : null;
for (const manifest of manifests) {
  const bytes = await readFile(manifest), baseline = JSON.parse(bytes);
  inputs.push({ manifest, sha256: sha(bytes) });
  for (const record of baseline.records) {
    const seedBytes = await readFile(record.inputFile);
    assert.equal(sha(seedBytes), record.seedSha256 ?? record.inputSha256, `Changed seed: ${record.label}`);
    const { unit, raw: previous } = JSON.parse(seedBytes);
    const artifactId = record.artifactId ?? record.inputArtifact;
    const abcPath = join(abcDirectory, `${record.artifactId ? 'browser' : record.label.split('-')[0]}.abc`);
    if (!verified.has(abcPath)) {
      const digest = createHash('sha256');
      for await (const chunk of createReadStream(abcPath)) digest.update(chunk);
      verified.set(abcPath, `sha256:${digest.digest('hex')}`);
    }
    assert.equal(verified.get(abcPath), artifactId, `Changed ABC: ${record.label}`);
    const catalog = { schemaVersion: 1, kind: 'source-unit-catalog', catalogId: canonicalHash({ unit }),
      artifactId, rawSnapshotId: previous.rawSnapshotId, recoveryContextId: null,
      status: 'complete', enumerationComplete: true,
      counts: { rawRecords: unit.originalRecordEntityIds.length, sourceUnits: 1, classes: unit.classes.length,
        functions: unit.functionCount, assignedFunctions: unit.functionCount }, units: [unit] };
    const input = { abcPath, catalog, sourceUnitKey: unit.sourceUnitKey, workerPath };
    const low = await decompiler.decompileSourceUnit(input);
    const legacy = await decompiler.decompileSourceUnit({ ...input, outputMode: 'readable-js', bindingEngine: 'legacy' });
    const semantic = await decompiler.decompileSourceUnit({ ...input, outputMode: 'readable-js' });
    const identities = value => value.functions.map(fn => fn.rawFunctionEntityKey).sort();
    assert.deepEqual(identities(low), identities(previous), `${record.label}: low-level identities`);
    assert.deepEqual(identities(semantic), identities(low), `${record.label}: semantic identities`);
    assert.equal(semantic.syntax.status, 'valid', `${record.label}: syntax`);
    const expected = new Map(legacy.functions.map(fn => [fn.rawFunctionEntityKey, fn.status]));
    for (const fn of semantic.functions) {
      assert.equal(fn.status, expected.get(fn.rawFunctionEntityKey), `${record.label}: changed status`);
      if (fn.status === 'emitted') {
        assert.ok(fn.functionSpan, `${record.label}: missing function body`);
        assert.ok(fn.functionSpan.end.offset > fn.functionSpan.start.offset, `${record.label}: empty body`);
      }
    }
    if (r2) {
      const previous = r2.records.find(item => item.label === record.label);
      assert.deepEqual(semantic.functions.map(fn => ({ entityKey: fn.rawFunctionEntityKey, status: fn.status,
        hasBody: fn.functionSpan !== null })), previous.functionEntities, `${record.label}: R2 function preservation`);
    }
    // Original instruction mappings remain available in the low-level view.
    const origins = new Map(low.origins?.map(origin => [origin.originSetId, origin]));
    let operationsWithPcRanges = 0;
    for (const fn of low.functions) for (const span of fn.operationSpans) {
      assert.ok(span.start.offset >= fn.functionSpan.start.offset && span.end.offset <= fn.functionSpan.end.offset);
      const ranges = span.originSetIds.flatMap(id => origins.get(id)?.pcRanges ?? []);
      if (ranges.length) operationsWithPcRanges++;
    }
    const describe = value => ({ ...readableMetrics(value.text),
      definedLexical: (value.text.match(/\b__ark_definedLexical\b/g) ?? []).length,
      lexicalLoads: (value.text.match(/\b__ark_loadLexical\b/g) ?? []).length,
      sha256: sha(value.text), generation: value.generation,
      ast: value.readableSource?.metrics, coverage: value.coverage, durationMs: value.metrics.durationMs,
      regionalOperations: new Set(value.functions.flatMap(fn => fn.operationSpans.filter(span =>
        span.originSetIds.some(id => value.origins?.some(origin => origin.originSetId === id))).map(span => span.sourceEntityId))).size,
      operationRanges: value.readableSource?.operationRanges?.length ?? 0 });
    const readableOrigins = new Map(semantic.origins?.map(origin => [origin.originSetId, origin]));
    for (const fn of semantic.functions) for (const span of fn.operationSpans) {
      assert.ok(fn.functionSpan && span.start.offset >= fn.functionSpan.start.offset && span.end.offset <= fn.functionSpan.end.offset);
      assert.ok(span.originSetIds.every(id => !readableOrigins.has(id) ||
        readableOrigins.get(id).functionEntityKey === fn.rawFunctionEntityKey), `${record.label}: foreign function origin`);
    }
    const result = { label: record.label, artifactId, sourceUnitKey: unit.sourceUnitKey, logicalPath: unit.logicalPath,
      functions: semantic.functions.length, operationsWithPcRanges, legacy: describe(legacy), semantic: describe(semantic),
      functionEntities: semantic.functions.map(fn => ({ entityKey: fn.rawFunctionEntityKey, status: fn.status,
        hasBody: fn.functionSpan !== null })),
      diagnosticCodes: [...new Set(semantic.readableSource?.bindingDiagnostics?.map(item => item.code) ?? [])] };
    records.push(result);
    await writeFile(join(sourcesDirectory, record.label + '.legacy.js'), legacy.text);
    await writeFile(join(sourcesDirectory, record.label + '.semantic.js'), semantic.text);
    console.log(JSON.stringify({ label: record.label, functions: result.functions,
      guards: [result.legacy.definedLexical, result.semantic.definedLexical],
      generation: result.semantic.generation, operationsWithPcRanges }));
  }
}
const uniqueUnits = [...new Map(records.map(record => [record.sourceUnitKey, record])).values()];
await writeFile(outputPath, JSON.stringify({ schemaVersion: 1, kind: 'semantic-bindings-panel',
  inputPolicy: 'historical-frozen-seed',
  capturedAt: new Date().toISOString(), baselineCommit: '321961f', implementation: `${stage} working tree`,
  inputs, totals: { entries: records.length, checkedFunctions: records.reduce((n, r) => n + r.functions, 0),
    uniqueUnits: uniqueUnits.length, uniqueFunctions: uniqueUnits.reduce((n, r) => n + r.functions, 0) }, records }, null, 2) + '\n');
