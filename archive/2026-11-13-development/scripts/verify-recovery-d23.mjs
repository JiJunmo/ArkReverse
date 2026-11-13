import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const [directory = 'reports/recovery-d23', panelPath = 'reports/recovery-d23-panel.json',
  outputPath = 'reports/recovery-d23-verification.json'] = process.argv.slice(2);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const json = async path => JSON.parse(await readFile(path, 'utf8'));
const baselinePath = 'benchmarks/baselines/2026-11-12-recovery-d1.json';
const baseline = await json(baselinePath), panel = await json(panelPath);
const targets = (await json('benchmarks/panels/recovery-d0-targets.json')).targets;
assert.deepEqual(panel.records.map(r => r.label), baseline.records.map(r => r.label));
const units = new Map(), records = [], obligations = [];
const lexStats = trace => {
  const result = { nativeCellReads: 0, literalReads: 0, namespaceAliasReads: 0, runtimeReads: 0 };
  for (const item of trace.functions) {
    const reads = new Map(item.reads);
    for (const op of item.fn.operations.filter(op => op.kind === 'Binding.LexicalLoad')) {
      const read = reads.get(op.operationId);
      if (read?.cellId) result.nativeCellReads++;
      else if (read?.kind === 'identifier' && read.bindingId?.startsWith('import:')) result.namespaceAliasReads++;
      else if (read) result.literalReads++;
      else result.runtimeReads++;
    }
  }
  return result;
};
for (const record of panel.records) {
  const before = await json(join('reports/recovery-d1', record.label + '.input.json'));
  const previous = baseline.records.find(r => r.label === record.label);
  const after = await json(join(directory, record.label + '.input.json'));
  const trace = await json(join(directory, record.label + '.trace.json'));
  const oldTrace = await json(join('reports/recovery-d1', record.label + '.trace.json'));
  units.set(record.label, { ...after, trace });
  assert.equal(hash(after.readable.text), record.sourceHash);
  assert.equal(after.low.text, before.low.text, record.label + ': low-level source changed');
  const identity = output => output.functions.map(f => [f.rawFunctionEntityKey, f.status, f.controlFlow]).sort();
  assert.deepEqual(identity(after.readable), identity(before.readable), record.label + ': function identity or CFG strategy changed');
  assert.equal(after.readable.syntax.status, 'valid');
  assert.ok(after.readable.functions.every(f => f.status === 'emitted' && f.functionSpan));
  assert.equal(after.readable.generation.fallbackReason, null);
  assert.equal(after.readable.readableSource.organization.scopeHelperInference, false);
  assert.equal(after.readable.readableSource.metrics.inputParses, 0);
  assert.equal(record.traceReplayMatchesProduction, true);
  assert.equal(record.bindingsHash, (await json('benchmarks/baselines/2026-11-11-recovery-d0.json')).records.find(r => r.label === record.label).bindingsHash);
  assert.deepEqual(record.classFacts, (await json('reports/recovery-d1-panel.json')).records.find(r => r.label === record.label).classFacts);
  for (const event of after.readable.readableSource.importEvents) {
    const fn = after.readable.functions.find(f => f.functionId === event.functionId);
    for (const id of [event.operationId, ...event.checkOperationIds])
      assert.ok(fn.operationSpans.some(span => span.sourceEntityId === id), `${record.label}: missing import/check origin ${id}`);
  }
  records.push({ label: record.label, sourceUnitKey: record.sourceUnitKey, sourceHash: record.sourceHash,
    lowHash: hash(after.low.text), lowUnchanged: true, identitiesAndControlFlowUnchanged: true,
    emittedFunctions: after.readable.functions.length, organization: after.readable.readableSource.organization,
    captures: { before: lexStats(oldTrace), after: lexStats(trace) }, imports: after.readable.readableSource.importRecovery,
    before: previous.after, after: record.metrics,
    temporaryDelta: record.metrics.temporaryDeclarations - previous.after.temporaryDeclarations,
    originEventsVerified: after.readable.readableSource.importEvents.length });
}
for (const target of targets.filter(t => t.phase === 'D2' && t.kind === 'binding-read')) {
  const unit = units.get(target.label), item = unit.trace.functions.find(f => f.fn.rawFunctionEntityKey === target.entityKey);
  const read = new Map(item.reads).get(target.operationId);
  assert.equal(read?.kind, 'identifier'); assert.ok(read.cellId, target.id + ': must be a real recovered cell');
  const cell = unit.trace.cells.find(c => c.cellId === read.cellId);
  const access = item.environment.accesses.find(a => a.operationId === target.operationId);
  assert.equal(cell.siteId, access.siteId); assert.equal(cell.slot, access.slot);
  const fn = unit.readable.functions.find(f => f.rawFunctionEntityKey === target.entityKey);
  assert.ok(unit.readable.text.slice(fn.functionSpan.start.offset, fn.functionSpan.end.offset).includes(read.name));
  obligations.push({ id: target.id, cellId: cell.cellId, bindingId: cell.bindingId, emittedName: read.name, passed: true });
}
const ledger = [];
for (const [label, name] of [['wallet-ability','onCreate'], ['wallet-stage','onCreate'], ['wallet-stage','afterPreLoad']]) {
  const unit = units.get(label), frozen = await json(join('reports/recovery-d0', label + '.trace.json'));
  const owner = frozen.functions.find(f => f.fn.name.endsWith('#' + name)); assert.ok(owner);
  const included = new Set([owner.fn.rawFunctionEntityKey]);
  let changed = true;
  while (changed) { changed = false;
    for (const fn of frozen.context.functions) if (!included.has(fn.rawEntityKey) && fn.definitionSites.some(s => included.has(s.ownerRawEntityKey))) {
      included.add(fn.rawEntityKey); changed = true;
    }
  }
  const raw = frozen.functions.filter(f => included.has(f.fn.rawFunctionEntityKey)).flatMap(f => f.fn.operations
    .filter(op => ['Binding.ExternalModuleLoad','Binding.LazyModuleLoad','Binding.ModuleNamespace'].includes(op.kind))
    .map(op => ({ functionEntityKey: f.fn.rawFunctionEntityKey, operationId: op.operationId, kind: op.kind, slot: Number(op.immediates[0]?.value) })));
  const events = unit.readable.readableSource.importEvents.filter(e => included.has(e.functionId));
  assert.deepEqual(events.map(e => e.operationId).sort(), raw.map(op => op.operationId).sort(), name + ': each frozen read must have exactly one event');
  ledger.push({ label, functionName: name, functionEntityKey: owner.fn.rawFunctionEntityKey, includesNestedFunctions: true,
    reads: raw.map(op => { const event = events.find(e => e.operationId === op.operationId);
      return { ...op, bindingId: event.bindingId, representation: event.representation, lazy: event.lazy,
        checkOperationIds: event.checkOperationIds, fusedCheck: event.fusedCheck, reason: event.reason, regionOriginVerified: true }; }) });
}
const testFiles = ['packages/application/dist/test/recovery-d23.test.js', 'packages/application/dist/test/v022-m3-modules.test.js',
  'packages/application/dist/test/creation-plan.test.js', 'packages/printer/dist/test/javascript-adapter.test.js'];
const testOutput = execFileSync(process.execPath, ['--test', '--test-reporter=tap', ...testFiles], { encoding: 'utf8' });
assert.match(testOutput, /^# fail 0$/m); assert.match(testOutput, /^# skipped 0$/m);
await writeFile(join(directory, 'controlled-tests.tap'), testOutput);
const paths = [...new Set([...Object.keys(baseline.implementation), 'packages/recover/src/import-bindings.ts',
  'packages/sir/src/analyze-initialization.ts', 'packages/printer/src/index.ts', 'packages/recover/src/index.ts',
  'scripts/capture-recovery-d0.mjs', 'scripts/verify-recovery-d23.mjs',
  'packages/application/test/recovery-d23.test.ts', 'packages/printer/test/javascript-adapter.test.ts',
  'fixtures/recovery-d23/compiled.json'])].sort();
const implementation = Object.fromEntries(await Promise.all(paths.map(async path => [path, hash(await readFile(path))])));
const sourceFingerprint = 'sha256:' + hash(JSON.stringify(implementation));
const observations = [
  'Consumed binding facts are observed from the production generator after naming and per-access placement; replay matches actual source',
  'Real async parent/child and protected callbacks use the same recovered cells; both frozen visible-check obligations are gated separately',
  'One physical slot storage bridges native variables and retained runtime access; ambiguous writers do not disable a safe sibling slot',
  'Controlled release/debug behavior covers early reads, throwing writes, block scopes, loop snapshots, suspension-time mutation and per-call independence',
  'Ordinary native imports preserve live snapshots and cyclic module errors; existing M3 alias/rename/namespace behavior remains executable',
  'Lazy reads retain branch/load/getter/error/callback traces and exact helper errors; a separated check observes the original snapshot after its callback',
  'Unobserved imports lacking declaration-phase evidence remain descriptors with an explicit diagnostic, never a guessed eager load',
];
const totals = Object.fromEntries(Object.keys(records[0].imports).map(key => [key, records.reduce((n,r) => n+r.imports[key],0)]));
const report = { schemaVersion: 1, kind: 'recovery-d23-verification', capturedDate: '2026-11-12', baselinePath,
  sourceFingerprint, implementation, controlledTests: { passed: true, skipped: 0, files: testFiles, outputHash: hash(testOutput),
    fixtureManifestHash: hash(await readFile('fixtures/recovery-d23/compiled.json')) }, totals, records, obligations, walletReadLedger: ledger, observations };
await writeFile(outputPath, JSON.stringify(report, null, 2) + '\n');
const evidence = { schemaVersion: 1, records: [
  { targetId: 'architecture.direct-module-consumer', passed: true, sourceFingerprint, observations: observations.slice(0,3),
    unitSourceHash: records.find(r => r.label === 'AccountPluginManager').sourceHash },
  { targetId: 'semantics.lazy-read-timing', passed: true, sourceFingerprint, observations: observations.slice(4), controlledTestOutputHash: hash(testOutput) },
] };
await writeFile(join(directory, 'stage-evidence.json'), JSON.stringify(evidence, null, 2) + '\n');
console.log(JSON.stringify({ units: records.length, functions: records.reduce((n,r) => n+r.emittedFunctions,0), totals,
  walletReads: ledger.map(l => ({ label: l.label, function: l.functionName, reads: l.reads.length })), outputPath }));
