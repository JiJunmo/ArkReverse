import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { renderReadableSource } from '../packages/source/dist/src/index.js';
import { inspectJavaScriptSyntax } from '../packages/printer/dist/src/index.js';
import { readableMetrics } from './lib/readable-metrics.mjs';

const [baselinePath, outputPath, ...args] = process.argv.slice(2);
const options = new Map();
for (let i = 0; i < args.length; i += 2) {
  const flag = args[i], value = args[i + 1];
  if (!['--inputs', '--before-inputs', '--expect-status'].includes(flag) || !value || options.has(flag))
    throw new Error(`Invalid panel option: ${flag}`);
  options.set(flag, value);
}
if (!baselinePath || !outputPath)
  throw new Error('Usage: compare-readable-panel.mjs <baseline.json> <output.json> [--inputs directory] [--before-inputs directory] [--expect-status entity-status.json]');
const inputsDirectory = options.get('--inputs');
const beforeInputs = options.get('--before-inputs');
const expectedStatuses = new Map(options.has('--expect-status')
  ? Object.entries(JSON.parse(await readFile(options.get('--expect-status'), 'utf8'))) : []);
const sha = value => createHash('sha256').update(value).digest('hex');
const baseline = JSON.parse(await readFile(baselinePath, 'utf8'));
const records = [];
for (const record of baseline.records) {
  const bytes = await readFile(record.inputFile);
  assert.equal(sha(bytes), record.inputSha256, `Changed input: ${record.label}`);
  const input = inputsDirectory ? await readFile(join(inputsDirectory, record.label + '.input.json')) : bytes;
  const { file, raw, stageTimingsMs } = JSON.parse(input);
  assert.equal(raw.artifactId, record.inputArtifact);
  assert.equal(raw.sourceUnitKey, record.sourceUnitKey);
  assert.deepEqual(raw.functions.map(fn => fn.rawFunctionEntityKey).sort(), record.functions.map(fn => fn.entityKey).sort(), `${record.label} identities`);
  const rawByKey = new Map(raw.functions.map(fn => [fn.rawFunctionEntityKey, fn]));
  const rawOrigins = new Map((raw.origins ?? []).map(origin => [origin.originSetId, origin]));
  const previousRaw = beforeInputs ? JSON.parse(await readFile(join(beforeInputs, record.label + '.input.json'), 'utf8')).raw : null;
  if (previousRaw) {
    assert.equal(previousRaw.artifactId, raw.artifactId);
    assert.equal(previousRaw.sourceUnitKey, raw.sourceUnitKey);
  }
  const previousByKey = new Map(previousRaw?.functions.map(fn => [fn.rawFunctionEntityKey, fn]));
  const previousOrigins = new Map(previousRaw?.origins?.map(origin => [origin.originSetId, origin]));
  let mappedOperations = 0, operationsWithPcRanges = 0, legacyParentSpans = 0;
  for (const fn of raw.functions) {
    if (fn.status !== 'emitted') continue;
    assert.ok(fn.functionSpan, `${record.label}: missing low-level function span`);
    assert.deepEqual(fn.operationSpans.map(span => span.sourceEntityId).sort(), [...fn.representedOperationIds].sort());
    for (const span of fn.operationSpans) {
      if (span.parentSpanId !== fn.functionSpan.spanId) {
        // Saved compatibility envelopes replaced the function span ID, but the printer
        // operation spans still point to the original ID for the same function.
        assert.equal(fn.functionSpan.spanId, `${raw.sourceId}:${fn.rawFunctionEntityKey}`);
        assert.equal(span.parentSpanId, `span:javascript:function:${fn.functionId}`);
        legacyParentSpans++;
      }
      assert.ok(span.start.offset >= fn.functionSpan.start.offset && span.end.offset <= fn.functionSpan.end.offset);
      const precise = span.originSetIds.flatMap(id => rawOrigins.has(id) ? [rawOrigins.get(id)] : []);
      assert.ok(precise.every(origin => origin.functionEntityKey === fn.rawFunctionEntityKey && origin.pcRanges.length > 0));
      if (precise.length) operationsWithPcRanges++;
    }
    mappedOperations += fn.operationSpans.length;
  }
  const start = performance.now(), result = renderReadableSource(file, raw.text);
  const syntax = inspectJavaScriptSyntax(result.text, { module: true, parsed: result.parsed });
  assert.deepEqual(syntax, [], `${record.label} syntax`);
  const functions = record.functions.map(fn => {
    const current = rawByKey.get(fn.entityKey);
    const expected = expectedStatuses.get(fn.entityKey) ?? fn.status;
    expectedStatuses.delete(fn.entityKey);
    assert.equal(current.status, expected, `${record.label}: generation status for ${fn.entityKey}`);
    const range = result.functionRanges.get(fn.entityKey);
    if (expected === 'emitted') assert.ok(range, `${record.label}: lost ${fn.entityKey}`);
    const text = range ? result.text.slice(range.start, range.end) : '';
    const metrics = readableMetrics(text, true);
    const previous = previousByKey.get(fn.entityKey);
    const originDiff = previous && comparePcCoverage(pcRanges(previous, previousOrigins), pcRanges(current, rawOrigins));
    return { entityKey: fn.entityKey, name: fn.name, status: current.status, reasons: current.reasons, controlFlow: current.controlFlow,
      ...(originDiff ? { originDiff } : {}),
      classification: current.status !== 'emitted' ? 'unsupported' : metrics.dispatchers ? 'structured-fallback' : 'readability',
      range: range ?? null, textSha256: sha(text), metrics };
  });
  records.push({ label: record.label, sourceUnitKey: record.sourceUnitKey, inputArtifact: record.inputArtifact,
    inputSha256: sha(input), rawRegenerated: !!inputsDirectory, mappedOperations, operationsWithPcRanges, legacyParentSpans,
    logicalPath: record.logicalPath, syntax: 'valid', before: record.metrics, after: readableMetrics(result.text),
    textSha256: sha(result.text), ranges: result.functionRanges.size, nested: result.scopes.filter(f => f.placement === 'nested').length,
    conversionMs: Math.round(performance.now() - start), metrics: result.metrics,
    ...(stageTimingsMs ? { stageTimingsMs } : {}), functions });
}
assert.equal(expectedStatuses.size, 0, `Unknown expected status keys: ${[...expectedStatuses.keys()].join(', ')}`);
const report = { schemaVersion: 1, kind: 'readable-panel-comparison', capturedAt: new Date().toISOString(), baselinePath,
  baselineSha256: sha(await readFile(baselinePath)), records,
  notes: [inputsDirectory ? 'Only the fixed source units were regenerated from original ABC; no whole-app import or export.' : 'Only the same cached low-level units were rendered; no whole-app import or export.',
    'Structural metrics measure readability, not semantic equivalence. Timing is a single observation, not a performance benchmark.',
    'Emitted function identities and syntax are checked, including nested callbacks.'] };
await writeFile(outputPath, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(records.map(row => ({ label: row.label, before: row.before, after: row.after,
  ranges: row.ranges, nested: row.nested })), null, 2));

function pcRanges(fn, origins) {
  const ranges = fn.operationSpans.flatMap(span => span.originSetIds.flatMap(id => origins.get(id)?.pcRanges ?? []))
    .map(range => [Number(range.startPc), Number(range.endPcExclusive)]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const union = [];
  for (const range of ranges) {
    const last = union.at(-1);
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else union.push(range);
  }
  return union;
}

function comparePcCoverage(before, after) {
  const subtract = (left, right) => {
    const uncovered = [];
    let first = 0;
    for (const [start, end] of left) {
      while (first < right.length && right[first][1] <= start) first++;
      let cursor = start;
      for (let i = first; i < right.length && right[i][0] < end; i++) {
        const [from, to] = right[i];
        if (from > cursor) uncovered.push([cursor, from]);
        cursor = Math.max(cursor, to);
      }
      if (cursor < end) uncovered.push([cursor, end]);
    }
    return uncovered;
  };
  return { lost: subtract(before, after), gained: subtract(after, before) };
}
