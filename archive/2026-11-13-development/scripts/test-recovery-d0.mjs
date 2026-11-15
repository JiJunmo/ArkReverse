import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import { declarationLedger } from './lib/recovery-d0-ledger.mjs';
import { verifyD0Proofs } from './verify-recovery-d0-proofs.mjs';

function mock(body, trace = { functions: [] }, metadata = []) {
  const text = 'class Example { run(arg0) {' + body + '} }';
  const source = ts.createSourceFile('test.js', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const method = source.statements[0].members[0];
  const result = { text, functions: [{ displayName: 'run', rawFunctionEntityKey: 'mock',
    functionSpan: { start: { offset: method.getStart(source) }, end: { offset: method.end } } }],
    readableSource: { operationRanges: metadata } };
  return { result, source, method, trace };
}
test('D0 ledger separates sibling declarations with the same spelling', () => {
  const x = mock('{let tmp0=arg0; use(tmp0);} {let tmp0=arg0; use(tmp0); use(tmp0);}');
  const rows = declarationLedger(x.result, x.trace, 'run').declarations;
  assert.equal(rows.length, 2); assert.notEqual(rows[0].id, rows[1].id);
  assert.notEqual(rows[0].scopeBindingId, rows[1].scopeBindingId);
  assert.deepEqual(rows.map(r => r.reads), [1, 2]);
});
test('D0 ledger counts increment and compound writes as reads', () => {
  const x = mock('let tmp0=arg0; tmp0++; let tmp1=arg0; tmp1+=2;');
  const rows = declarationLedger(x.result, x.trace, 'run').declarations;
  assert.deepEqual(rows.map(r => r.reads), [1, 1]);
  assert.ok(rows.every(r => r.reason !== 'unused_generated_target_keep_all_rhs_effects'));
});
test('D0 unknown effects do not become necessary or dead automatically', () => {
  const x = mock('const tmp0=arg0.value; callback(); consume(tmp0, tmp0);');
  const row = declarationLedger(x.result, x.trace, 'run').declarations[0];
  assert.equal(row.classification, 'unresolved'); assert.equal(row.reads, 2);
});
test('D0 does not certify a catch value merely because it has one SSA root', () => {
  const x = mock('let phi0; try {run();} catch(error) {phi0=error;} consume(phi0);');
  const declaration = x.method.body.statements[0].declarationList.declarations[0];
  x.result.readableSource.operationRanges = [{ functionEntityKey: 'mock', start: x.method.getStart(x.source), end: x.method.end,
    operationIds: ['catch'], bindingIds: ['b'] }];
  x.trace.functions = [{ fn: { operations: [{ operationId: 'catch', kind: 'Core.CatchPhi', resultValueIds: ['v'], operandValueIds: [] }] },
    ast: { bindings: [{ bindingId: 'b', name: declaration.name.text, valueId: 'v' }] } }];
  const row = declarationLedger(x.result, x.trace, 'run').declarations[0];
  assert.equal(row.classification, 'unresolved');
});
test('D0 own semantic witnesses verify snapshots and legal expression recovery', () => {
  const proofs = verifyD0Proofs(); assert.equal(proofs.length, 6); assert.ok(proofs.every(p => p.passed));
});
