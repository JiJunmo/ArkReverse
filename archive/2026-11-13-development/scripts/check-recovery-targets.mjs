import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import ts from 'typescript';

const [privateDirectory = 'reports/recovery-d0', output = 'reports/recovery-d0-target-results.json', mode] = process.argv.slice(2);
const phase = mode?.startsWith('--phase=') ? mode.slice('--phase='.length) : null;
if (mode && mode !== '--baseline' && !/^--phase=D[1-7]$/.test(mode)) throw Error('Expected --baseline or --phase=D1..D7');
const manifest = JSON.parse(await readFile('benchmarks/panels/recovery-d0-targets.json', 'utf8'));
const units = new Map(), results = [];
async function input(label) {
  if (!units.has(label)) units.set(label, { ...JSON.parse(await readFile(join(privateDirectory, label + '.input.json'), 'utf8')),
    trace: JSON.parse(await readFile(join(privateDirectory, label + '.trace.json'), 'utf8')) });
  return units.get(label);
}
function astCounts(unit, entityKey, guardName) {
  const fn = unit.readable.functions.find(f => f.rawFunctionEntityKey === entityKey);
  assert.ok(fn?.functionSpan);
  const source = ts.createSourceFile('target.js', unit.readable.text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  let root; const find = node => { if (ts.isFunctionLike(node) && node.body && node.getStart(source) === fn.functionSpan.start.offset) root = node; ts.forEachChild(node, find); }; find(source); assert.ok(root);
  const counts = { forOf: 0, dispatchers: 0, standaloneLiteral: 0, nullishIf: 0, legacyModuleReads: 0, rawCalls: 0, namedCaptureGuards: 0 };
  const containsNullish = node => node.kind === ts.SyntaxKind.NullKeyword || ts.isVoidExpression(node) || !!ts.forEachChild(node, containsNullish);
  const visit = node => {
    if (node !== root && ts.isFunctionLike(node) && !unit.includeNested) return;
    if (ts.isForOfStatement(node)) counts.forOf++;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && /^__ark_dispatchState|^__ark_regionState_/.test(node.name.text)) counts.dispatchers++;
    if (ts.isExpressionStatement(node) && (ts.isStringLiteral(node.expression) || ts.isNumericLiteral(node.expression))) counts.standaloneLiteral++;
    if (ts.isIfStatement(node) && containsNullish(node.expression)) counts.nullishIf++;
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      if (node.expression.text === '__ark_loadExternalModule') counts.legacyModuleReads++;
      if (node.expression.text === '__ark_call') counts.rawCalls++;
      if (node.expression.text === '__ark_definedLexical' && node.arguments[1] && ts.isStringLiteral(node.arguments[1]) && node.arguments[1].text === guardName) counts.namedCaptureGuards++;
    }
    ts.forEachChild(node, visit);
  }; visit(root); return counts;
}
for (const target of manifest.targets) {
  let actual, status;
  if (target.kind === 'stage-evidence') {
    // Architecture consumption, held-out semantics and packaged runtime require
    // explicit evidence; absence never becomes a passing/skipped test.
    let evidence;
    try { evidence = JSON.parse(await readFile(join(privateDirectory, 'stage-evidence.json'), 'utf8')); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    const record = evidence?.records?.find(r => r.targetId === target.id);
    actual = record ?? null;
    status = record?.passed === true && record?.sourceFingerprint && record?.observations?.length ? 'pass' : record ? 'fail' : 'not-measured';
  } else {
    const unit = await input(target.label);
    if (target.kind === 'member-kind') actual = unit.unit.classes.flatMap(c => c.methods).find(f => f.entityKey === target.entityKey)?.memberKind ?? 'missing';
    else if (target.kind === 'binding-read') actual = unit.trace.functions.find(f => f.fn.rawFunctionEntityKey === target.entityKey)?.reads.some(([id]) => id === target.operationId) ?? false;
    else if (target.kind === 'ast-count') actual = astCounts({ ...unit, includeNested: target.includeNested }, target.entityKey, target.guardName)[target.metric];
    else throw Error('Unknown target predicate: ' + target.kind);
    status = actual === target.expected ? 'pass' : 'fail';
  }
  results.push({ id: target.id, phase: target.phase, status, actual, expected: target.expected ?? 'evidence with source identity and observations' });
  if (mode === '--baseline') assert.equal(status, target.baselineStatus, target.id + ': frozen initial result changed');
}
const summary = Object.fromEntries(['pass', 'fail', 'not-measured'].map(s => [s, results.filter(r => r.status === s).length]));
await writeFile(output, JSON.stringify({ schemaVersion: 1, kind: 'recovery-target-check', summary, ...(phase ? { gatePhase: phase } : {}), results }, null, 2) + '\n');
console.log(JSON.stringify(summary));
if (mode !== '--baseline' && results.some(r => (!phase || r.phase === phase) && r.status !== 'pass')) process.exitCode = 1;
