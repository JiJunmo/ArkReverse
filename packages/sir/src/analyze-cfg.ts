import { canonicalHash, compareText } from "./canonical.js";
import type { BlockAnalysisFacts, EdgeAnalysisFacts, FunctionAnalysisFacts, NaturalLoopFacts,
  SccAnalysisFacts, SirAnalysisCoverage, SirAnalysisV1 } from "./analysis-model.js";
import type { SirFunction, SirProgramV1 } from "./model.js";
import { validateSirAnalysis, validateSirProgram } from "./validate.js";

export function analyzeSir(program: SirProgramV1): SirAnalysisV1 {
  const inputErrors = validateSirProgram(program);
  if (inputErrors.length > 0) throw new Error(`Cannot analyze invalid SIR: ${inputErrors.join("; ")}`);
  const functions = program.functions.map(analyzeFunction);
  const coverage = computeAnalysisCoverage(functions);
  const unsigned = { schemaVersion: 1 as const, kind: "sir-analysis" as const,
    canonicalization: "canonical-json-v1" as const, sirId: program.sirId,
    sirStatus: program.status, sirSemantics: program.semantics, functions, coverage };
  const result: SirAnalysisV1 = { ...unsigned, analysisId: canonicalHash(unsigned) };
  const errors = validateSirAnalysis(result, program);
  if (errors.length > 0) throw new Error(`SIR analysis invariant failure: ${errors.join("; ")}`);
  return result;
}

export function analyzeFunction(fn: SirFunction): FunctionAnalysisFacts {
  const blockOrder = fn.blocks.map((block) => block.blockId);
  const blockSet = new Set(blockOrder);
  const successors = new Map(blockOrder.map((id) => [id, fn.edges.filter((edge) => edge.fromBlockId === id)
    .sort((a, b) => a.successorIndex - b.successorIndex || compareText(a.edgeId, b.edgeId))]));
  const predecessors = new Map(blockOrder.map((id) => [id, fn.edges.filter((edge) => edge.toBlockId === id)
    .sort((a, b) => compareText(a.edgeId, b.edgeId))]));
  const reachable = traverse(fn.entryBlockId, (id) => successors.get(id)?.map((edge) => edge.toBlockId) ?? [], blockSet);
  const exitBlockIds = blockOrder.filter((id) => (successors.get(id)?.length ?? 0) === 0);
  const canReachExit = traverseMany(exitBlockIds, (id) => predecessors.get(id)?.map((edge) => edge.fromBlockId) ?? [], blockSet);
  const dominators = fixedDominators(blockOrder, reachable, fn.entryBlockId, predecessors, false);
  const postDominators = fixedDominators(blockOrder, canReachExit, null, successors, true, new Set(exitBlockIds));
  const immediateDominators = immediateRelations(blockOrder, dominators);
  const immediatePostDominators = immediateRelations(blockOrder, postDominators);
  const rawSccs = tarjan(blockOrder, successors);
  const sccByBlock = new Map<string, string>();
  const sccs: SccAnalysisFacts[] = rawSccs.map((component): SccAnalysisFacts => {
    const blockIds = component.sort(byBlockOrder(blockOrder));
    const sccId = `${fn.functionId}:scc:${blockIds[0]}`;
    for (const id of blockIds) sccByBlock.set(id, sccId);
    const members = new Set(blockIds);
    const entryEdges = fn.edges.filter((edge) => members.has(edge.toBlockId) && !members.has(edge.fromBlockId))
      .map((edge) => edge.edgeId).sort(compareText);
    const cyclic = blockIds.length > 1 || fn.edges.some((edge) => edge.fromBlockId === blockIds[0] && edge.toBlockId === blockIds[0]);
    const entryTargets = new Set(fn.edges.filter((edge) => entryEdges.includes(edge.edgeId)).map((edge) => edge.toBlockId));
    if (fn.entryBlockId !== null && members.has(fn.entryBlockId)) entryTargets.add(fn.entryBlockId);
    const reducible = cyclic && entryTargets.size === 1 &&
      blockIds.every((id) => dominators.get(id)?.has([...entryTargets][0]!) ?? false);
    return { sccId, blockIds, cyclic, entryEdgeIds: entryEdges,
      classification: !cyclic ? "acyclic" : reducible ? "reducible-loop-region" : "irreducible-loop-region" };
  }).sort((a, b) => byBlockOrder(blockOrder)(a.blockIds[0]!, b.blockIds[0]!));
  const naturalLoops = findNaturalLoops(fn, blockOrder, predecessors, dominators);
  const phiUses = phiEdgeUses(fn);
  const { liveIn, liveOut } = liveness(fn, blockOrder, successors, phiUses);
  const blocks: BlockAnalysisFacts[] = fn.blocks.map((block) => ({
    blockId: block.blockId, reachable: reachable.has(block.blockId), canReachExit: canReachExit.has(block.blockId),
    dominatorBlockIds: sortedSet(dominators.get(block.blockId) ?? new Set([block.blockId]), blockOrder),
    immediateDominatorBlockId: immediateDominators.get(block.blockId) ?? null,
    postDominatorBlockIds: sortedSet(postDominators.get(block.blockId) ?? new Set([block.blockId]), blockOrder),
    immediatePostDominatorBlockId: immediatePostDominators.get(block.blockId) ?? null,
    sccId: sccByBlock.get(block.blockId)!,
    liveInValueIds: [...(liveIn.get(block.blockId) ?? [])].sort(compareText),
    liveOutValueIds: [...(liveOut.get(block.blockId) ?? [])].sort(compareText),
  }));
  const edges: EdgeAnalysisFacts[] = fn.edges.map((edge): EdgeAnalysisFacts => {
    const outgoing = successors.get(edge.fromBlockId) ?? [];
    const explicit = edge.kind !== "unknown";
    return { edgeId: edge.edgeId,
      kind: explicit ? edge.kind : outgoing.length === 1 ? "unconditional" : "unclassified",
      evidence: edge.kind === "true" || edge.kind === "false" ? "graph-branch-evidence" :
        explicit ? "explicit-sir-evidence" :
        outgoing.length === 1 ? "single-successor-cfg" : "insufficient-evidence",
      phiUseValueIds: [...(phiUses.get(edge.edgeId) ?? [])].sort(compareText) };
  }).sort((a, b) => compareText(a.edgeId, b.edgeId));
  return { functionId: fn.functionId, graphRevision: fn.graphRevision, entryBlockId: fn.entryBlockId,
    exitBlockIds, reachableBlockIds: blockOrder.filter((id) => reachable.has(id)),
    nonTerminatingBlockIds: blockOrder.filter((id) => reachable.has(id) && !canReachExit.has(id)),
    blocks, edges, sccs, naturalLoops };
}

function fixedDominators(blockOrder: readonly string[], domain: ReadonlySet<string>, entry: string | null,
                         incoming: ReadonlyMap<string, readonly { readonly fromBlockId: string; readonly toBlockId: string }[]>,
                         reverse: boolean, roots = new Set(entry === null ? [] : [entry])): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  for (const id of blockOrder) result.set(id, !domain.has(id) || roots.has(id) ? new Set([id]) : new Set(domain));
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of reverse ? [...blockOrder].reverse() : blockOrder) {
      if (!domain.has(id) || roots.has(id)) continue;
      const adjacent = (incoming.get(id) ?? []).map((edge) => reverse ? edge.toBlockId : edge.fromBlockId)
        .filter((candidate) => domain.has(candidate));
      const next = new Set<string>([id]);
      if (adjacent.length > 0) for (const candidate of intersect(adjacent.map((item) => result.get(item)!))) next.add(candidate);
      if (!sameSet(next, result.get(id)!)) { result.set(id, next); changed = true; }
    }
  }
  return result;
}

function immediateRelations(order: readonly string[], sets: ReadonlyMap<string, ReadonlySet<string>>): Map<string, string | null> {
  const result = new Map<string, string | null>();
  for (const id of order) {
    const strict = [...(sets.get(id) ?? [])].filter((item) => item !== id);
    strict.sort((a, b) => (sets.get(b)?.size ?? 0) - (sets.get(a)?.size ?? 0) || compareText(a, b));
    result.set(id, strict[0] ?? null);
  }
  return result;
}

/** Postdominators of a finite region quotient. All absent successors denote the synthetic exit.
 * The caller must first prove the quotient acyclic; cycles with no terminating path must not be
 * mistaken for a common tail. The synthetic node never escapes this analysis API. */
export function analyzeRegionPostDominators(order: readonly string[], successors: ReadonlyMap<string, readonly string[]>): ReadonlyMap<string, string | null> {
  let exit = "__region_exit__";
  while (order.includes(exit)) exit += "_";
  const domain = new Set([...order, exit]);
  const outgoing = new Map([...domain].map(id => [id, (successors.get(id)?.length ? successors.get(id)! : [exit])
    .map(target => ({ fromBlockId: id, toBlockId: domain.has(target) ? target : exit }))]));
  outgoing.set(exit, []);
  const sets = fixedDominators([...order, exit], domain, null, outgoing, true, new Set([exit]));
  const immediate = immediateRelations(order, sets);
  return new Map(order.map(id => [id, immediate.get(id) === exit ? null : immediate.get(id) ?? null]));
}

function tarjan(order: readonly string[], successors: ReadonlyMap<string, readonly { readonly toBlockId: string }[]>): string[][] {
  let nextIndex = 0;
  const indices = new Map<string, number>(); const low = new Map<string, number>();
  const stack: string[] = []; const onStack = new Set<string>(); const result: string[][] = [];
  const visit = (id: string) => {
    indices.set(id, nextIndex); low.set(id, nextIndex); nextIndex += 1; stack.push(id); onStack.add(id);
    for (const edge of successors.get(id) ?? []) {
      const target = edge.toBlockId;
      if (!indices.has(target)) { visit(target); low.set(id, Math.min(low.get(id)!, low.get(target)!)); }
      else if (onStack.has(target)) low.set(id, Math.min(low.get(id)!, indices.get(target)!));
    }
    if (low.get(id) === indices.get(id)) {
      const component: string[] = [];
      while (stack.length > 0) { const item = stack.pop()!; onStack.delete(item); component.push(item); if (item === id) break; }
      result.push(component);
    }
  };
  for (const id of order) if (!indices.has(id)) visit(id);
  return result;
}

function findNaturalLoops(fn: SirFunction, order: readonly string[],
                          predecessors: ReadonlyMap<string, readonly { readonly edgeId: string; readonly fromBlockId: string }[]>,
                          dominators: ReadonlyMap<string, ReadonlySet<string>>): NaturalLoopFacts[] {
  const byHeader = new Map<string, { edges: string[]; blocks: Set<string> }>();
  for (const edge of fn.edges) {
    if (edge.kind === "exception" || edge.kind === "resume") continue;
    if (!(dominators.get(edge.fromBlockId)?.has(edge.toBlockId) ?? false)) continue;
    const item = byHeader.get(edge.toBlockId) ?? { edges: [], blocks: new Set([edge.toBlockId]) };
    item.edges.push(edge.edgeId); item.blocks.add(edge.fromBlockId);
    // A self-loop's source is already the header. Walking its predecessors would incorrectly
    // absorb the loop preheader and every earlier block into the natural loop.
    const work = edge.fromBlockId === edge.toBlockId ? [] : [edge.fromBlockId];
    while (work.length > 0) for (const pred of predecessors.get(work.pop()!) ?? []) {
      if (!item.blocks.has(pred.fromBlockId)) { item.blocks.add(pred.fromBlockId); work.push(pred.fromBlockId); }
    }
    byHeader.set(edge.toBlockId, item);
  }
  return [...byHeader].sort(([a], [b]) => byBlockOrder(order)(a, b)).map(([header, item]) => ({
    loopId: `${fn.functionId}:loop:${header}`, headerBlockId: header,
    backEdgeIds: item.edges.sort(compareText), blockIds: sortedSet(item.blocks, order),
  }));
}

function phiEdgeUses(fn: SirFunction): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const operation of fn.operations) for (const phi of operation.phiOperands) {
    if (phi.kind !== "predecessor-edge" || phi.edgeId === null) continue;
    const values = result.get(phi.edgeId) ?? []; values.push(phi.valueId); result.set(phi.edgeId, values);
  }
  return result;
}

function liveness(fn: SirFunction, order: readonly string[],
                  successors: ReadonlyMap<string, readonly { readonly edgeId: string; readonly toBlockId: string }[]>,
                  phiUses: ReadonlyMap<string, readonly string[]>) {
  const operations = new Map(fn.operations.map((item) => [item.operationId, item]));
  const use = new Map<string, Set<string>>(); const def = new Map<string, Set<string>>();
  for (const block of fn.blocks) {
    const blockUse = new Set<string>(); const blockDef = new Set<string>();
    for (const id of block.operationIds) {
      const operation = operations.get(id)!;
      const edgePhiValues = new Set(operation.phiOperands.filter((item) => item.kind === "predecessor-edge").map((item) => item.valueId));
      for (const value of operation.operandValueIds) if (!edgePhiValues.has(value) && !blockDef.has(value)) blockUse.add(value);
      for (const value of operation.resultValueIds) blockDef.add(value);
    }
    use.set(block.blockId, blockUse); def.set(block.blockId, blockDef);
  }
  const liveIn = new Map(order.map((id) => [id, new Set<string>()]));
  const liveOut = new Map(order.map((id) => [id, new Set<string>()]));
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of [...order].reverse()) {
      const out = new Set<string>();
      for (const edge of successors.get(id) ?? []) {
        for (const value of liveIn.get(edge.toBlockId) ?? []) out.add(value);
        for (const value of phiUses.get(edge.edgeId) ?? []) out.add(value);
      }
      const inside = new Set(use.get(id));
      for (const value of out) if (!def.get(id)?.has(value)) inside.add(value);
      if (!sameSet(out, liveOut.get(id)!) || !sameSet(inside, liveIn.get(id)!)) {
        liveOut.set(id, out); liveIn.set(id, inside); changed = true;
      }
    }
  }
  return { liveIn, liveOut };
}

export function computeAnalysisCoverage(functions: readonly FunctionAnalysisFacts[]): SirAnalysisCoverage {
  const blocks = functions.flatMap((item) => item.blocks); const edges = functions.flatMap((item) => item.edges);
  const sccs = functions.flatMap((item) => item.sccs);
  return { functions: functions.length, blocks: blocks.length, reachableBlocks: blocks.filter((item) => item.reachable).length,
    nonTerminatingBlocks: blocks.filter((item) => item.reachable && !item.canReachExit).length,
    sccs: sccs.length, cyclicSccs: sccs.filter((item) => item.cyclic).length,
    irreducibleSccs: sccs.filter((item) => item.classification === "irreducible-loop-region").length,
    naturalLoops: functions.reduce((count, item) => count + item.naturalLoops.length, 0),
    classifiedEdges: edges.filter((item) => item.kind !== "unclassified").length,
    unclassifiedEdges: edges.filter((item) => item.kind === "unclassified").length,
    phiEdgeUses: edges.reduce((count, item) => count + item.phiUseValueIds.length, 0) };
}

function traverse(start: string | null, next: (id: string) => readonly string[], domain: ReadonlySet<string>): Set<string> {
  return start === null ? new Set() : traverseMany([start], next, domain);
}
function traverseMany(starts: readonly string[], next: (id: string) => readonly string[], domain: ReadonlySet<string>): Set<string> {
  const seen = new Set<string>(); const work = [...starts].reverse();
  while (work.length > 0) { const id = work.pop()!; if (seen.has(id) || !domain.has(id)) continue;
    seen.add(id); for (const target of [...next(id)].reverse()) work.push(target); }
  return seen;
}
function intersect(sets: readonly Set<string>[]): Set<string> {
  if (sets.length === 0) return new Set(); return new Set([...sets[0]!].filter((item) => sets.slice(1).every((set) => set.has(item))));
}
function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean { return a.size === b.size && [...a].every((item) => b.has(item)); }
function sortedSet(values: ReadonlySet<string>, order: readonly string[]): string[] { return [...values].sort(byBlockOrder(order)); }
function byBlockOrder(order: readonly string[]): (a: string, b: string) => number {
  const indices = new Map(order.map((id, index) => [id, index]));
  return (a, b) => (indices.get(a) ?? Number.MAX_SAFE_INTEGER) - (indices.get(b) ?? Number.MAX_SAFE_INTEGER) || compareText(a, b);
}
