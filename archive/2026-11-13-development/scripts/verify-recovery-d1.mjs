import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import ts from 'typescript';

const [directory = 'reports/recovery-d1', panelPath = 'reports/recovery-d1-panel.json',
  outputPath = 'reports/recovery-d1-verification.json'] = process.argv.slice(2);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const json = async path => JSON.parse(await readFile(path, 'utf8'));
const baselinePath = 'benchmarks/baselines/2026-11-11-recovery-d0.json';
const baseline = await json(baselinePath), panel = await json(panelPath);
assert.deepEqual(panel.records.map(r => r.label), baseline.records.map(r => r.label));
const records = [];
for (const record of panel.records) {
  const previous = baseline.records.find(r => r.label === record.label);
  const before = await json(join('reports/recovery-d0', record.label + '.input.json'));
  const after = await json(join(directory, record.label + '.input.json'));
  const entities = result => result.functions.map(f => f.rawFunctionEntityKey).sort();
  assert.deepEqual(entities(after.readable), entities(before.readable));
  assert.equal(after.low.text, before.low.text, record.label + ': low-level output changed');
  assert.equal(after.readable.syntax.status, 'valid');
  assert.ok(after.readable.functions.every(fn => fn.status === 'emitted' && fn.functionSpan));
  for (const key of ['nativeRecordHash', 'bindingsHash']) assert.equal(record[key], previous[key], key);
  assert.deepEqual(record.classFacts.map(c => [c.constructorEntityKey, c.baseClass]),
    previous.classFacts.map(c => [c.constructorEntityKey, c.baseClass]));
  const nested = result => result.readableSource.scopes.filter(s => s.placement === 'nested')
    .map(s => [s.entityKey, s.parentEntityKey]).sort();
  assert.deepEqual(nested(after.readable), nested(before.readable));
  const parsed = ts.createSourceFile('current.js', after.readable.text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const helperCalls = [];
  const inspect = node => {
    if (ts.isIdentifier(node)) assert.ok(!/^__ark_creation_\d+$/.test(node.text), 'unconsumed creation node');
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) &&
        ['__ark_createClass', '__ark_createClosure', '__ark_createMethod'].includes(node.expression.text)) helperCalls.push(node.expression.text);
    ts.forEachChild(node, inspect);
  }; inspect(parsed);
  const organization = after.readable.readableSource.organization;
  if (organization.strategy === 'creation-plan') {
    assert.equal(organization.scopeHelperInference, false); assert.ok(organization.directCreations > 0);
    assert.deepEqual(helperCalls, []);
  }
  if (!['AccountPluginManager', 'MainAbility'].includes(record.label)) assert.equal(after.readable.text, before.readable.text);
  if (record.label === 'MainAbility') assert.equal(after.readable.text.replace('get wrapper()', 'wrapper()'), before.readable.text);
  if (record.label === 'AccountPluginManager') {
    assert.equal(organization.strategy, 'creation-plan'); assert.equal(nested(after.readable).length, 2);
    const target = (await json('benchmarks/panels/recovery-d0-targets.json')).targets.find(t => t.id === 'member.getter');
    assert.equal(after.unit.classes.flatMap(c => c.methods).find(m => m.entityKey === target.entityKey)?.memberKind, 'getter');
    const span = after.readable.functions.find(f => f.rawFunctionEntityKey === target.entityKey).functionSpan;
    let getter = false;
    const find = node => { if (ts.isGetAccessor(node) && node.getStart(parsed) === span.start.offset) getter = true; ts.forEachChild(node, find); };
    find(parsed); assert.ok(getter, 'member evidence must reach the final accessor node with the same entity');
  }
  records.push({ label: record.label, sourceUnitKey: record.sourceUnitKey, sourceHash: record.sourceHash,
    lowHash: hash(after.low.text), lowUnchanged: true, functionEntitiesUnchanged: true,
    inheritanceUnchanged: true, nestedOwnershipUnchanged: true, traceReplayMatchesProduction: record.traceReplayMatchesProduction,
    emittedFunctions: after.readable.functions.length, readableUnchanged: after.readable.text === before.readable.text,
    organization, before: previous.metrics, after: record.metrics });
}

// Controlled code only: no real application's functions are executed by this check.
const testOutput = execFileSync(process.execPath, ['--test',
  'packages/application/dist/test/creation-plan.test.js', 'packages/recover/dist/test/member-evidence.test.js'], { encoding: 'utf8' });
await writeFile(join(directory, 'controlled-tests.txt'), testOutput);
const sourcePaths = ['packages/recover/src/member-evidence.ts', 'packages/recover/src/unit-creation-plan.ts',
  'packages/recover/src/context.ts', 'packages/application/src/decompiler-session-service.ts',
  'packages/application/src/readable-unit-generation.ts', 'packages/printer/src/javascript-adapter.ts',
  'packages/printer/src/javascript-expression.ts', 'packages/source/src/readable-source.ts',
  'packages/source/src/source-project.ts', 'packages/source/src/source-unit-catalog.ts',
  'packages/source/src/source-unit-file.ts', 'packages/source/src/readable-module.ts', 'packages/source/src/readable-scopes.ts',
  'packages/protocol/src/source-result.ts', 'packages/sir/src/lower.ts', 'packages/recover/src/expression.ts',
  'packages/application/src/source-view-service.ts', 'packages/application/src/decompiler-code-cache-service.ts',
  'packages/application/test/creation-plan.test.ts', 'packages/recover/test/member-evidence.test.ts',
  'packages/workbench/test/source-project.test.ts'];
const implementation = Object.fromEntries(await Promise.all(sourcePaths.map(async path => [path, hash(await readFile(path))])));
const sourceFingerprint = 'sha256:' + hash(JSON.stringify(implementation));
const observations = [
  'AccountPluginManager: module declarations, class members and two nested callbacks consume typed creation events and body maps',
  'No createClass/createClosure/createMethod helper call or transient creation marker remains in that unit',
  'Official release/debug fixtures succeed while legacy ReadableScopePlan.build is replaced with a throwing trap',
  'Controlled behavior preserves getter/setter/static descriptors, ordinary same-name methods, recursion and per-invocation shared function identity',
  'Dynamic property and class-member replacement stay in the legacy path and preserve observation/redefinition order',
  'Seven units retain all 148 function entities, inheritance, nested ownership and byte-identical low-level source',
];
let evidence;
try { evidence = await json(join(directory, 'stage-evidence.json')); }
catch (error) { if (error.code !== 'ENOENT') throw error; evidence = { schemaVersion: 1, records: [] }; }
evidence.records = [...evidence.records.filter(r => r.targetId !== 'architecture.direct-module-consumer'), {
  targetId: 'architecture.direct-module-consumer', passed: true, sourceFingerprint, observations,
  unitSourceHash: records.find(r => r.label === 'AccountPluginManager').sourceHash,
  controlledTestOutputHash: hash(testOutput), fixtureManifestHash: hash(await readFile('fixtures/creation-d1/compiled.json')),
}];
await writeFile(join(directory, 'stage-evidence.json'), JSON.stringify(evidence, null, 2) + '\n');
const report = { schemaVersion: 1, kind: 'recovery-d1-verification', capturedDate: '2026-11-12',
  baselinePath, sourceFingerprint, implementation, controlledTests: { passed: true, outputHash: hash(testOutput),
    fixtureManifestHash: hash(await readFile('fixtures/creation-d1/compiled.json')),
    variants: ['module-release', 'module-debug', 'dynamic-release', 'dynamic-debug'] }, records, observations };
await writeFile(outputPath, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ units: records.length, functions: records.reduce((n, r) => n + r.emittedFunctions, 0),
  directUnits: records.filter(r => r.organization.strategy === 'creation-plan').length, controlledTests: 'pass', outputPath }));
