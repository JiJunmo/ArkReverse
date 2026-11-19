import assert from 'node:assert/strict';
import test from 'node:test';
import { planNormalRegions, type NormalRegionItem, type SirFunction } from '../src/index.js';

function graph(targets: readonly (readonly number[])[]): SirFunction {
  const edges = targets.flatMap((next, from) => next.map((to, index) => ({ edgeId: `${from}/${index}`,
    fromBlockId: String(from), toBlockId: String(to), successorIndex: index,
    kind: next.length === 2 ? index === 0 ? 'true' as const : 'false' as const : 'unknown' as const,
    evidence: 'sir-explicit' as const })));
  return { functionId: 'regions', graphRevision: 1, rawFunctionEntityKey: null, moduleName: 'test', name: 'test',
    role: 'top-level', target: 'dynamic', importStatus: 'complete', semantics: 'complete', entryBlockId: '0', endBlockId: null,
    parameterValueIds: [], operations: [], values: [], edges,
    blocks: targets.map((_, i) => ({ blockId: String(i), rpoIndex: i, immediateDominatorBlockId: null,
      flags: { start: i === 0, end: false, loopHead: false, loopPreheader: false, tryBegin: false, tryBody: false, tryEnd: false, catchBegin: false, catchBody: false },
      predecessorEdgeIds: edges.filter(e => e.toBlockId === String(i)).map(e => e.edgeId),
      successorEdgeIds: edges.filter(e => e.fromBlockId === String(i)).map(e => e.edgeId), operationIds: [] })) };
}
function compare(fn: SirFunction, seed: number): void {
  const plan = planNormalRegions(fn); assert.ok(plan, JSON.stringify(fn.edges));
  const trace = (structured: boolean): string[] => {
    let random = seed, visits = 0; const result: string[] = [], outgoing = new Map(fn.blocks.map(b => [b.blockId, fn.edges.filter(e => e.fromBlockId === b.blockId)]));
    const choose = () => { random = (Math.imul(random, 1664525) + 1013904223) >>> 0; return random >>> 30 & 1; };
    const visit = (id: string) => { result.push(id); if (++visits > 120) throw 'limit'; };
    type Completion = { kind: 'break' | 'continue' | 'return'; region?: string };
    const states = new Map<string, string>();
    const run = (items: readonly NormalRegionItem[]): Completion | undefined => {
      for (const item of items) {
        switch (item.kind) {
          case 'block': visit(item.blockId); if (!outgoing.get(item.blockId)!.length) return { kind: 'return' }; break;
          case 'copies': result.push(item.edgeId); break;
          case 'if': { const exit = run(choose() === 0 ? item.yes : item.no); if (exit) return exit; break; }
          case 'state': states.set(item.regionId, item.blockId); return { kind: 'continue', region: item.regionId };
          case 'break': case 'continue': return { kind: item.kind, region: item.regionId };
          case 'loop': case 'dispatch': {
            if (item.kind === 'dispatch') states.set(item.regionId, item.entryBlockId);
            for (;;) {
              const exit = run(item.kind === 'loop' ? item.body : item.cases.find(c => c.blockId === states.get(item.regionId))!.body);
              if (exit?.kind === 'break' && exit.region === item.regionId) break;
              if (exit && !(exit.kind === 'continue' && exit.region === item.regionId)) return exit;
              if (!exit) throw new Error('Region fell through instead of transferring');
            }
          }
        }
      }
      return undefined;
    };
    try {
      if (structured) run(plan.items);
      else { let block = fn.entryBlockId!; for (;;) {
        visit(block); const edges = outgoing.get(block)!; if (!edges.length) break;
        const edge = edges[edges.length === 2 ? choose() : 0]!; result.push(edge.edgeId); block = edge.toBlockId;
      } }
    } catch (error) { if (error !== 'limit') throw error; }
    return result;
  };
  assert.deepEqual(trace(true), trace(false), JSON.stringify({ seed, fn, plan }));
}

test('normal regions preserve nested loops, early exits, shared tails, outer transfers and header effects', () => {
  for (const edges of [
    [[1], [2, 8], [3, 6], [4, 5], [2], [1], [7, 1], [8], []],
    [[1, 2], [3], [3], [4, 5], [3], []],
    [[1], [2, 5], [3, 4], [1], [5], []],
    [[1, 2], [], [3, 4], [5], [5], []],
    [[1], [1]],
  ]) for (let seed = 1; seed <= 20; seed++) compare(graph(edges), seed);
});

test('irreducible cycles use a local dispatcher with the linear prefix and shared tail outside', () => {
  const fn = graph([[1], [2, 3], [3, 4], [2, 4], [5], []]);
  const plan = planNormalRegions(fn)!; assert.equal(plan.localDispatcherCount, 1);
  assert.equal(plan.items[0]?.kind, 'block'); assert.ok(plan.items.some(i => i.kind === 'dispatch'));
  assert.equal(plan.items.at(-1)?.kind, 'block');
  for (let seed = 1; seed < 30; seed++) compare(fn, seed);
});

test('bounded normal region proof never silently consumes exception/resume edges or partial two-way polarity', () => {
  for (const kind of ['exception', 'resume', 'unknown'] as const) {
    const fn = graph([[1, 2], [], []]);
    assert.equal(planNormalRegions({ ...fn, edges: fn.edges.map((e, i) => i === 0 ? { ...e, kind } : e) }), null);
  }
});

test('deterministic graph differential covers accepted normal regions and bounded fallback', () => {
  let random = 97, accepted = 0;
  const next = (max: number) => { random = (Math.imul(random, 1664525) + 1013904223) >>> 0; return (random >>> 10) % max; };
  for (let sample = 0; sample < 300; sample++) {
    const count = 3 + next(7), fn = graph(Array.from({ length: count }, (_, i) => i === count - 1 ? [] : Array.from({ length: 1 + next(2) }, () => next(count))));
    if (planNormalRegions(fn)) { accepted++; for (let seed = 1; seed <= 3; seed++) compare(fn, seed); }
  }
  assert.ok(accepted > 150, `Only ${accepted} plans accepted`);
});

test('shared single-entry join deduplicates continuations after real abrupt exits but never across synthetic boundaries', () => {
  const base = graph([[1, 3], [2, 3], [], []]);
  const countBlock = (items: readonly NormalRegionItem[], id: string): number =>
    items.reduce((sum, item) => sum + (item.kind === 'block' && item.blockId === id ? 1 :
      item.kind === 'if' ? countBlock(item.yes, id) + countBlock(item.no, id) :
      item.kind === 'loop' ? countBlock(item.body, id) :
      item.kind === 'dispatch' ? item.cases.reduce((acc, c) => acc + countBlock(c.body, id), 0) : 0), 0);
  const returnOp = (blockId: string, operationId: string): SirFunction['operations'][number] => ({
    operationId, sourceNodeId: operationId, blockId, order: 0, kind: 'Control.Return',
    opcode: { isa: 'dynamic', value: 0, name: 'RETURN' }, conditionCode: null,
    operandValueIds: [], operandRoles: [], resultValueIds: [], immediates: [],
    payload: { status: 'none', values: [], unavailableReason: null }, phiOperands: [], semanticStatus: 'lowered',
    effects: { reads: [], writes: [], mayInvokeUserCode: false, mayThrow: false,
      maySuspend: false, allocatesIdentity: false, orderBarrier: false },
    lowering: { ruleId: 'test', catalogOpcodeName: 'RETURN', catalogSemanticsStatus: 'official', reason: 'fixture' },
    originSetIds: [],
  });
  // With real Control.Return on block 2, block 3 is lifted once after the outer `if`.
  const withReturn: SirFunction = {
    ...base,
    operations: [returnOp('2', 'ret2'), returnOp('3', 'ret3')],
    blocks: base.blocks.map(b => b.blockId === '2' ? { ...b, operationIds: ['ret2'] } :
      b.blockId === '3' ? { ...b, operationIds: ['ret3'] } : b),
  };
  const deduped = planNormalRegions(withReturn)!;
  assert.ok(deduped);
  assert.equal(countBlock(deduped.items, '3'), 1);
  assert.equal(deduped.items.at(-1)?.kind, 'block');
  for (let seed = 1; seed <= 20; seed++) compare(withReturn, seed);

  // Without Control.Return/Control.Throw on block 2 (synthetic boundary like for-of repeat or try/catch exit),
  // block 3 must NOT be lifted after the outer `if` so an empty block 2 cannot fall through into block 3.
  const synthetic = planNormalRegions(base)!;
  assert.ok(synthetic);
  assert.notEqual(synthetic.items.at(-1)?.kind, 'block');
  for (let seed = 1; seed <= 20; seed++) compare(base, seed);

  // Explicit RegionExitCompletion contract:
  // 1. "normal" synthetic boundary is never crossed.
  const normalContract = planNormalRegions(base, new Map(), new Set(), 'region', undefined, {
    exitCompletions: new Map([['2', { kind: 'normal', continuesTo: 'header' }]]),
    enclosingRegionIds: new Set(['iter0']),
  })!;
  assert.notEqual(normalContract.items.at(-1)?.kind, 'block');

  // 2. "break" targeting an enclosing region whose continuation is outside `scope.members` IS lifted once.
  const validBreak = planNormalRegions(base, new Map(), new Set(), 'region', undefined, {
    exitCompletions: new Map([['2', { kind: 'break', targetRegionId: 'iter0', continuesTo: 'outside' }]]),
    enclosingRegionIds: new Set(['iter0']),
  })!;
  assert.equal(countBlock(validBreak.items, '3'), 1);
  assert.equal(validBreak.items.at(-1)?.kind, 'block');

  // 3. "break" targeting an unknown/non-enclosing region or continuing inside `scope.members` is rejected.
  const unknownTargetBreak = planNormalRegions(base, new Map(), new Set(), 'region', undefined, {
    exitCompletions: new Map([['2', { kind: 'break', targetRegionId: 'unknown', continuesTo: 'outside' }]]),
    enclosingRegionIds: new Set(['iter0']),
  })!;
  assert.notEqual(unknownTargetBreak.items.at(-1)?.kind, 'block');

  const inScopeBreak = planNormalRegions(base, new Map(), new Set(), 'region', undefined, {
    exitCompletions: new Map([['2', { kind: 'break', targetRegionId: 'iter0', continuesTo: '3' }]]),
    enclosingRegionIds: new Set(['iter0']),
  })!;
  assert.notEqual(inScopeBreak.items.at(-1)?.kind, 'block');

  // 4. "continue" targeting an enclosing region is lifted, but unknown target is rejected.
  const validContinue = planNormalRegions(base, new Map(), new Set(), 'region', undefined, {
    exitCompletions: new Map([['2', { kind: 'continue', targetRegionId: 'iter0' }]]),
    enclosingRegionIds: new Set(['iter0']),
  })!;
  assert.equal(countBlock(validContinue.items, '3'), 1);

  const invalidContinue = planNormalRegions(base, new Map(), new Set(), 'region', undefined, {
    exitCompletions: new Map([['2', { kind: 'continue', targetRegionId: 'other' }]]),
    enclosingRegionIds: new Set(['iter0']),
  })!;
  assert.notEqual(invalidContinue.items.at(-1)?.kind, 'block');

  // 5. Nested loop inside an arm that has both an early exit (4) and an exit to shared tail (5):
  // child.join is null, so lifting 5 across the outer `if` is rejected to preserve trace equivalence.
  const loopWithEarlyExitInBranch = graph([[1, 5], [2, 5], [3, 4], [2, 5], [], []]);
  const withLoopReturns: SirFunction = {
    ...loopWithEarlyExitInBranch,
    operations: [returnOp('4', 'ret4'), returnOp('5', 'ret5')],
    blocks: loopWithEarlyExitInBranch.blocks.map(b => b.blockId === '4' ? { ...b, operationIds: ['ret4'] } :
      b.blockId === '5' ? { ...b, operationIds: ['ret5'] } : b),
  };
  for (let seed = 1; seed <= 25; seed++) compare(withLoopReturns, seed);
});
