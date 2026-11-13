import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sha } from './lib/recovery-d0-ledger.mjs';
import { loadBytecodeSemanticsCatalogForVersion } from '../packages/abckit/dist/src/index.js';

const [privateDirectory = 'reports/recovery-d0', firstPath = 'reports/recovery-d0-run1.json', secondPath = 'reports/recovery-d0-run2.json'] = process.argv.slice(2);
const first = JSON.parse(await readFile(firstPath, 'utf8')), second = JSON.parse(await readFile(secondPath, 'utf8'));
assert.deepEqual(first, second, 'Repeated production capture differs');
assert.equal(first.scope.units, 7); assert.equal(first.scope.functions, 148);
for (const record of first.records) {
  const semantics = await loadBytecodeSemanticsCatalogForVersion(record.bytecodeVersion); assert.ok(semantics);
  record.semantics = { profileId: semantics.profileId, isaVersion: semantics.isaVersion,
    catalogHash: sha(JSON.stringify(semantics)), officialSource: semantics.source };
}
const ledger = JSON.parse(await readFile('reports/recovery-d0-ledger.json', 'utf8'));
const targets = JSON.parse(await readFile('reports/recovery-d0-target-results.json', 'utf8'));
assert.equal(ledger.records.flatMap(r => r.declarations).length, 146);
const implementation = [];
async function sourceFiles(path) {
  for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const file = join(path, entry.name);
    if (entry.isDirectory()) await sourceFiles(file);
    else if (entry.name.endsWith('.ts')) implementation.push({ path: file, sha256: sha(await readFile(file)) });
  }
}
for (const name of ['abckit', 'sir', 'recover', 'printer', 'source', 'application']) await sourceFiles(`packages/${name}/src`);
const fixtureInventory = [];
for (const family of ['bindings', 'v023-scopes', 'v022-m2', 'readable-values', 'readable-regions', 'readable-exceptions', 'readable-protected-relay']) {
  const path = `fixtures/${family}/compiled.json`, compiled = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(sha(await readFile(compiled.source)), compiled.sourceSha256);
  for (const f of compiled.fixtures) assert.equal(sha(Buffer.from(f.base64, 'base64')), f.sha256);
  fixtureInventory.push({ family, manifestHash: sha(await readFile(path)), source: compiled.source,
    sourceHash: compiled.sourceSha256, compiler: compiled.compiler,
    variants: compiled.fixtures.map(f => ({ id: f.id, sha256: f.sha256 })), execution: 'inventory-verified; not rerun as a full suite in D0' });
}
const comparison = JSON.parse(await readFile('benchmarks/baselines/2026-11-11-xpanda-r4-comparison.json', 'utf8'));
const controlled = JSON.parse(await readFile('reports/xpanda-r34-review/controlled.json', 'utf8'));
const reference = JSON.parse(await readFile('reports/xpanda-r34-review/reference.json', 'utf8'));
assert.equal(reference.commit, comparison.xpanda.commit);
const referenceOutputs = [];
for (const record of first.records) {
  const ref = reference.records.find(r => r.moduleName === record.moduleName && r.artifactId === record.artifactId);
  assert.ok(ref, 'Reference artifact/module differs: ' + record.label);
  referenceOutputs.push({ label: record.label, artifactId: record.artifactId,
    sourceHash: sha(await readFile(`reports/xpanda-r34-review/${record.label}.xpanda.js`)) });
}
const auditTools = [];
for (const path of ['scripts/capture-recovery-d0.mjs', 'scripts/analyze-recovery-d0.mjs', 'scripts/check-recovery-targets.mjs',
  'scripts/freeze-recovery-d0.mjs', 'scripts/lib/recovery-d0-ledger.mjs', 'scripts/verify-recovery-d0-proofs.mjs',
  'benchmarks/panels/recovery-d0-reviews.json', 'benchmarks/panels/recovery-d0-targets.json'])
  auditTools.push({ path, sha256: sha(await readFile(path)) });
const units = new Map();
for (const record of first.records) units.set(record.label, {
  ...JSON.parse(await readFile(join(privateDirectory, record.label + '.input.json'), 'utf8')),
  trace: JSON.parse(await readFile(join(privateDirectory, record.label + '.trace.json'), 'utf8')) });
const getFn = (label, name) => units.get(label).trace.functions.find(f => f.fn.name === name || f.fn.name.endsWith('#' + name));
const fact = (x, op) => ({ functionEntityKey: x.fn.rawFunctionEntityKey, operationId: op.operationId,
  pc: /@pc:(\d+):op$/.exec(op.operationId)?.[1] ?? null, kind: op.kind,
  opcode: op.opcode?.name, blockId: op.blockId, inputRoles: op.operandRoles });
const getterOwner = getFn('AccountPluginManager', 'func_main_0');
const getterOp = getterOwner.fn.operations.find(o => o.kind === 'Dyn.DefineGetterSetterByValue');
assert.ok(getterOp);
const captureFacts = [];
for (const [label, name, guardName] of [['wallet-ability', '#~@0>@3*#', 'y124'], ['browser-lazy-wrapper', '#~@0>@2**#u317', 'o317']]) {
  const x = getFn(label, name), definitions = new Map(x.fn.operations.flatMap(o => o.resultValueIds.map(id => [id, o])));
  for (const op of x.fn.operations.filter(o => o.kind === 'Guard.DefinedLexical' && o.payload.values.some(v => v.kind === 'string' && v.displayText === guardName))) {
    let producer = definitions.get(op.operandValueIds[op.operandRoles.indexOf('value')]);
    while (producer?.kind === 'Core.Move') producer = definitions.get(producer.operandValueIds[0]);
    const access = x.environment.accesses.find(a => a.operationId === producer?.operationId); assert.ok(access?.siteId);
    const owner = units.get(label).trace.functions.find(f => f.environment.sites.some(s => s.siteId === access.siteId)); assert.ok(owner);
    captureFacts.push({ label, guardName, guard: fact(x, op), load: fact(x, producer), siteId: access.siteId, slot: access.slot,
      ownerFunctionEntityKey: owner.fn.rawFunctionEntityKey, ownerName: owner.fn.name,
      ownerHasException: owner.fn.edges.some(e => e.kind === 'exception'), ownerHasGeneratorProtocol: owner.fn.operations.some(o => o.kind.startsWith('Generator.')),
      directReadResolved: x.reads.some(([id]) => id === producer.operationId),
      legacySourceAlreadyHasCaptureAlias: true,
      firstBlocker: 'recover/bindings.ts local cell eligibility excludes exception/generator owners; initialization/callback placement also needs language-level binding proof' });
  }
}
const iterator = getFn('AccountPluginManager', 'createPluginList');
const iteratorResult = units.get('AccountPluginManager').readable.functions.find(f => f.rawFunctionEntityKey === iterator.fn.rawFunctionEntityKey);
const imports = getFn('wallet-ability', 'onCreate');
const moduleOps = imports.fn.operations.filter(o => ['Binding.LazyModuleLoad', 'Binding.ExternalModuleLoad'].includes(o.kind));
const chains = [
  { id: 'module-and-capture', phases: ['D1', 'D2', 'D3'], getter: fact(getterOwner, getterOp), captureFacts,
    moduleReads: moduleOps.map(o => fact(imports, o)),
    firstBlockers: ['accessor definition kind is absent from member catalog despite explicit raw operation', 'new capture eligibility still excludes selected owner shapes', 'module table knows lazy slots, but module-load/guard events are not emitted as high-level bindings'],
    requiredPreservation: ['one runtime allocation per original creation', 'shared mutable cell identity', 'declaration and initialization timing', 'read-before-initialization error', 'per-event lazy read order and failure'],
    hypotheses: ['D1 direct creation-driven consumer replaces helper reconstruction', 'D2 native binding semantics preserve errors at original initialization positions', 'D3 separates import identity from per-event lazy reading'] },
  { id: 'loop-and-cleanup', phases: ['D4'], functionEntityKey: iterator.fn.rawFunctionEntityKey,
    currentStrategy: iteratorResult.controlFlow, exceptionRegions: iterator.fn.exceptionRegions,
    protocolOperations: iterator.fn.operations.filter(o => /Iterator|AssertObject/.test(o.kind)).map(o => fact(iterator, o)),
    firstBlocker: 'protected-unmerged-handler prevents composing iterator loop and cleanup; subsequent whole-function fallbacks reject cycle/handler shape',
    requiredPreservation: ['next/done/value event order', 'return getter/call count', 'break/return/throw completion', 'original versus close-error precedence', 'shared tail once'],
    hypothesis: 'D4 reduces protocol and protected subregions into one loop region before composing outer flow, without dropping exception edges' },
  { id: 'cross-branch-expression', phases: ['D5'], functionEntityKey: ledger.records[0].functionEntityKey,
    declarationIds: ledger.records.flatMap(r => r.declarations.filter(d => d.classification === 'recoverable').map(d => d.id)),
    firstBlocker: 'shape, effect and identity facts are split across early SIR decisions and later AST rewrites; some existing post rules never see a consumable region',
    requiredPreservation: ['callee receiver and method snapshot', 'argument order', 'single getter read', 'list snapshot across logger callback', 'no repeated module read'],
    hypothesis: 'D5 exposes conditional/call/literal forms after D2-D4 and reruns affected fact-aware transforms; all listed recoverable declarations are discharged' },
];
const compactLedger = { ...ledger, records: ledger.records.map(r => ({ ...r,
  sourceHash: first.records.find(x => x.label === r.label).sourceHash,
  declarations: r.declarations.map(({ private: _private, ...row }) => row) })) };
const totals = Object.fromEntries(['recoverable', 'necessary', 'unresolved'].map(c => [c, compactLedger.records.flatMap(r => r.declarations).filter(d => d.classification === c).length]));
const baseline = { ...first, capturedDate: '2026-11-11', repeatedCaptureEqual: true,
  implementation: { sourceFingerprint: sha(JSON.stringify(implementation)), files: implementation,
    workerHash: sha(await readFile('build/dev/native/arkr-raw-inspect')), node: process.version, auditTools },
  ledger: { path: 'benchmarks/baselines/2026-11-11-recovery-d0-ledger.json', declarations: 146, totals },
  targetResults: targets, chains, fixtureInventory,
  reference: { version: comparison.xpanda.version, commit: comparison.xpanda.commit, outputs: referenceOutputs, controlled,
    realMethodEquivalence: 'not established; no real application code executed',
    structuralReference: 'reports/xpanda-r34-review/*.xpanda.js',
    snapshotCountermodel: 'The reference register output repeats the list property and nullable API property; our own minimal callback/getter models demonstrate why repetition needs proof. Not a claim of observed real-app failure.' } };
await writeFile('benchmarks/baselines/2026-11-11-recovery-d0-ledger.json', JSON.stringify(compactLedger, null, 2) + '\n');
await writeFile('benchmarks/baselines/2026-11-11-recovery-d0.json', JSON.stringify(baseline, null, 2) + '\n');
console.log(JSON.stringify({ repeatedEqual: true, functions: 148, declarations: 146, totals, targets: targets.summary, captureWitnesses: captureFacts.length }));
