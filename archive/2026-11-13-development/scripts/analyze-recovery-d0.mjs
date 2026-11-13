import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { declarationLedger, sha } from './lib/recovery-d0-ledger.mjs';
import { verifyD0Proofs } from './verify-recovery-d0-proofs.mjs';

const [privateDirectory = 'reports/recovery-d0', output = 'reports/recovery-d0-ledger.json'] = process.argv.slice(2);
const records = [];
const reviews = JSON.parse(await readFile('benchmarks/panels/recovery-d0-reviews.json', 'utf8'));
const proofs = verifyD0Proofs();
for (const [label, method, expected] of [['AccountPluginManager', 'register', 10], ['wallet-ability', 'onCreate', 19],
  ['browser-lazy-wrapper', 'handleOnWindowStageCreate', 117]]) {
  const { readable } = JSON.parse(await readFile(join(privateDirectory, label + '.input.json'), 'utf8'));
  const trace = JSON.parse(await readFile(join(privateDirectory, label + '.trace.json'), 'utf8'));
  const ledger = { label, ...declarationLedger(readable, trace, method) };
  for (const review of reviews.records.filter(r => r.label === label)) {
    assert.equal(review.sourceHash, sha(readable.text), 'Reviewed input changed; do not apply old ordinal reviews');
    for (const id of review.declarationIds) {
      const d = ledger.declarations.find(d => d.id === id); assert.ok(d, 'Reviewed declaration missing');
      assert.ok(proofs.some(p => p.id === review.proofId && p.passed));
      Object.assign(d, { classification: review.classification, reason: review.reason,
        evidence: { proofId: review.proofId, explanation: review.explanation, scope: 'reviewed bytecode/AST pattern plus own countermodel; not real-app execution' } });
    }
  }
  assert.equal(ledger.declarations.length, expected, label + ': pinned declaration denominator changed');
  assert.equal(new Set(ledger.declarations.map(d => d.id)).size, expected);
  for (const d of ledger.declarations) assert.ok(d.functionEntityKey && d.source.operationIds.every(id => trace.functions.some(f => f.fn.operations.some(op => op.operationId === id))));
  records.push(ledger);
  console.log(JSON.stringify({ label, declarations: expected, classes: Object.fromEntries(['recoverable', 'necessary', 'unresolved'].map(c => [c, ledger.declarations.filter(d => d.classification === c).length])) }));
}
await writeFile(output, JSON.stringify({ schemaVersion: 1, kind: 'recovery-d0-declaration-ledger', proofs, records }, null, 2) + '\n');
