import type { FunctionAnalysisFacts, SirAnalysisV1 } from "./analysis-model.js";
import { canonicalHash, compareText } from "./canonical.js";
import type { ImportedEdge, SirFunction, SirProgramV1 } from "./model.js";
import type { FunctionSchedule, SirScheduleV1 } from "./schedule-model.js";
import type { FunctionStructure, RecoveredRegion, RegionArm, SirStructureV1, StructureCoverage,
  StructureItem, StructuredTransfer } from "./structure-model.js";
import { validateSirAnalysis, validateSirProgram, validateSirSchedule } from "./validate.js";
import { validateSirStructure } from "./validate-structure.js";

interface Candidate extends Omit<RecoveredRegion, "items"> { readonly set: ReadonlySet<string> }

export function structureSir(program: SirProgramV1, analysis: SirAnalysisV1,
                             schedule: SirScheduleV1): SirStructureV1 {
  const sirErrors = validateSirProgram(program);
  if (sirErrors.length > 0) throw new Error(`Cannot structure invalid SIR: ${sirErrors.join("; ")}`);
  const analysisErrors = validateSirAnalysis(analysis, program);
  if (analysisErrors.length > 0) throw new Error(`Cannot structure invalid analysis: ${analysisErrors.join("; ")}`);
  const scheduleErrors = validateSirSchedule(schedule, program, analysis);
  if (scheduleErrors.length > 0) throw new Error(`Cannot structure invalid schedule: ${scheduleErrors.join("; ")}`);
  const facts = new Map(analysis.functions.map((item) => [item.functionId, item]));
  const schedules = new Map(schedule.functions.map((item) => [item.functionId, item]));
  const functions = program.functions.map((fn) => structureFunction(fn, facts.get(fn.functionId)!, schedules.get(fn.functionId)!));
  const coverage = computeStructureCoverage(functions);
  const unsigned = { schemaVersion: 1 as const, kind: "sir-structure" as const,
    canonicalization: "canonical-json-v1" as const, sirId: program.sirId, analysisId: analysis.analysisId,
    scheduleId: schedule.scheduleId, sirStatus: program.status, sirSemantics: program.semantics, functions, coverage };
  const result: SirStructureV1 = { ...unsigned, structureId: canonicalHash(unsigned) };
  const errors = validateSirStructure(result, program, analysis, schedule);
  if (errors.length > 0) throw new Error(`SIR structure invariant failure: ${errors.join("; ")}`);
  return result;
}

export function structureFunction(fn: SirFunction, facts: FunctionAnalysisFacts,
                                  _schedule: FunctionSchedule): FunctionStructure {
  const order = fn.blocks.map((item) => item.blockId);
  const position = new Map(order.map((id, index) => [id, index]));
  const edgeFacts = new Map(facts.edges.map((item) => [item.edgeId, item]));
  const blockFacts = new Map(facts.blocks.map((item) => [item.blockId, item]));
  const loopByHeader = new Map(facts.naturalLoops.map((item) => [item.headerBlockId, item]));
  const candidates: Candidate[] = [];
  const blockedForRecovery = new Set<string>();

  for (const scc of facts.sccs.filter((item) => item.classification === "irreducible-loop-region")) {
    candidates.push(candidate(fn, "fallback", "degraded", scc.blockIds, scc.blockIds[0] ?? null, null, [], [], [],
      "The cyclic SCC has multiple entries or lacks a dominating header; structured control flow would be speculative."));
    scc.blockIds.forEach((id) => blockedForRecovery.add(id));
  }

  for (const loop of facts.naturalLoops) {
    if (loop.blockIds.some((id) => blockedForRecovery.has(id))) continue;
    const members = new Set(loop.blockIds);
    const insideEdges = fn.edges.filter((edge) => members.has(edge.fromBlockId));
    const unsafe = insideEdges.some((edge) => edge.kind === "exception" || edge.kind === "resume") ||
      loop.blockIds.some((id) => !blockFacts.get(id)?.reachable);
    const exits = insideEdges.filter((edge) => !members.has(edge.toBlockId));
    const bodyEntries = fn.edges.filter((edge) => edge.fromBlockId === loop.headerBlockId && members.has(edge.toBlockId) &&
      edge.toBlockId !== loop.headerBlockId);
    if (unsafe) {
      candidates.push(candidate(fn, "fallback", "degraded", loop.blockIds, loop.headerBlockId, null, [], [], [],
        "The loop crosses an exception/resume or unreachable boundary."));
      loop.blockIds.forEach((id) => blockedForRecovery.add(id));
    } else {
      const join = uniqueTargets(exits).length === 1 ? exits[0]!.toBlockId : null;
      const arms: RegionArm[] = [
        ...bodyEntries.map((edge) => arm("loop-body", edge.toBlockId, [edge.edgeId],
          loop.blockIds.filter((id) => id !== loop.headerBlockId))),
        ...exits.map((edge) => arm("loop-exit", edge.toBlockId, [edge.edgeId], [])),
      ];
      const continues = insideEdges.filter((edge) => edge.toBlockId === loop.headerBlockId &&
        loop.backEdgeIds.includes(edge.edgeId)).map((edge) => edge.edgeId).sort(compareText);
      const breaks = exits.filter((edge) => edge.fromBlockId !== loop.headerBlockId).map((edge) => edge.edgeId).sort(compareText);
      candidates.push(candidate(fn, "loop", "recovered", loop.blockIds, loop.headerBlockId, join, arms, continues, breaks,
        exits.length === 0 ? "A natural loop has a dominating header and no outgoing CFG edge, so it is a proven infinite loop." :
          "A natural loop has a dominating header, explicit member set, and proven CFG exits."));
    }
  }

  const recognizedBranchHeaders = new Set<string>();
  for (const block of fn.blocks) {
    if (blockedForRecovery.has(block.blockId) || loopByHeader.has(block.blockId)) continue;
    const outgoing = outgoingEdges(fn, block.blockId);
    const trueEdge = outgoing.find((edge) => edgeFacts.get(edge.edgeId)?.kind === "true");
    const falseEdge = outgoing.find((edge) => edgeFacts.get(edge.edgeId)?.kind === "false");
    const join = blockFacts.get(block.blockId)?.immediatePostDominatorBlockId ?? null;
    if (outgoing.length === 2 && trueEdge !== undefined && falseEdge !== undefined && join !== null) {
      const left = collectArm(fn, trueEdge.toBlockId, join, block.blockId, blockFacts);
      const right = collectArm(fn, falseEdge.toBlockId, join, block.blockId, blockFacts);
      if (left !== null && right !== null && disjoint(left, right)) {
        const blocks = [block.blockId, ...order.filter((id) => left.has(id) || right.has(id))];
        const proposed = candidate(fn, "if", "recovered", blocks, block.blockId, join,
          [arm("true", trueEdge.toBlockId, [trueEdge.edgeId], order.filter((id) => left.has(id))),
           arm("false", falseEdge.toBlockId, [falseEdge.edgeId], order.filter((id) => right.has(id)))], [], [],
          "Two evidenced boolean edges reconverge at the immediate post-dominator.");
        if (candidates.every((item) => compatibleSets(proposed.set, item.set))) {
          candidates.push(proposed); recognizedBranchHeaders.add(block.blockId); continue;
        }
      }
    }
    const switchEdges = outgoing.filter((edge) => edgeFacts.get(edge.edgeId)?.kind === "switch-case");
    if (outgoing.length >= 2 && switchEdges.length === outgoing.length && join !== null) {
      const armSets = switchEdges.map((edge) => collectArm(fn, edge.toBlockId, join, block.blockId, blockFacts));
      if (armSets.every((set) => set !== null) && pairwiseDisjoint(armSets as ReadonlySet<string>[])) {
        const blocks = [block.blockId, ...order.filter((id) => armSets.some((set) => set?.has(id)))];
        const proposed = candidate(fn, "switch", "recovered", blocks, block.blockId, join,
          switchEdges.map((edge, index) => arm("case", edge.toBlockId,
            [edge.edgeId], order.filter((id) => armSets[index]!.has(id)))), [], [],
          "Every outgoing edge has explicit switch-case evidence and reconverges at the immediate post-dominator.");
        if (candidates.every((item) => compatibleSets(proposed.set, item.set))) {
          candidates.push(proposed); recognizedBranchHeaders.add(block.blockId); continue;
        }
      }
    }
  }

  for (const block of fn.blocks) {
    const outgoing = outgoingEdges(fn, block.blockId);
    if (outgoing.length > 1 && !blockedForRecovery.has(block.blockId) && !loopByHeader.has(block.blockId) &&
        !recognizedBranchHeaders.has(block.blockId)) {
      candidates.push(candidate(fn, "fallback", "degraded", [block.blockId], block.blockId, null, [], [], [],
        "The block has multiple successors without enough edge evidence for if or switch recovery."));
      blockedForRecovery.add(block.blockId);
    }
  }

  const unreachable = order.filter((id) => !blockFacts.get(id)?.reachable &&
    !candidates.some((item) => item.set.has(id)));
  if (unreachable.length > 0) {
    candidates.push(candidate(fn, "fallback", "degraded", unreachable, unreachable[0]!, null, [], [], [],
      "The blocks are unreachable from the function entry and remain available as explicit CFG."));
  }

  const controlSets = candidates.map((item) => item.set);
  const sequenceEligible = new Set(order.filter((id) => !controlSets.some((set) => set.has(id))));
  const visited = new Set<string>();
  for (const start of order) {
    if (!sequenceEligible.has(start) || visited.has(start)) continue;
    const chain = [start]; visited.add(start);
    let current = start;
    while (true) {
      const outgoing = outgoingEdges(fn, current);
      if (outgoing.length !== 1 || edgeFacts.get(outgoing[0]!.edgeId)?.kind !== "unconditional") break;
      const next = outgoing[0]!.toBlockId;
      const incoming = fn.edges.filter((edge) => edge.toBlockId === next);
      if (!sequenceEligible.has(next) || visited.has(next) || incoming.length !== 1) break;
      chain.push(next); visited.add(next); current = next;
    }
    if (chain.length > 1) candidates.push(candidate(fn, "sequence", "recovered", chain, chain[0]!, null, [], [], [],
      "Every adjacent block has one unconditional outgoing edge and one incoming edge."));
  }

  const regions = materializeRegions(selectRepresentableCandidates(candidates), order, position);
  const nested = new Set(regions.flatMap((region) => region.items.filter((item) => item.kind === "region").map((item) => item.id)));
  const top = regions.filter((region) => !nested.has(region.regionId));
  const topBlocks = new Set(top.flatMap((region) => region.blockIds));
  const body = layoutItems(order, top, order.filter((id) => !topBlocks.has(id)), position);
  const transfers = fn.edges.map((edge) => classifyTransfer(edge, facts, regions)).sort((a, b) => compareText(a.edgeId, b.edgeId));
  return { functionId: fn.functionId, graphRevision: fn.graphRevision, entryBlockId: fn.entryBlockId,
    body, regions: regions.sort((a, b) => position.get(a.blockIds[0]!)! - position.get(b.blockIds[0]!)! ||
      compareText(a.regionId, b.regionId)), transfers };
}

function selectRepresentableCandidates(candidates: readonly Candidate[]): Candidate[] {
  const selected = [...candidates];
  while (true) {
    let conflict: { outer: Candidate; inner: Candidate } | undefined;
    for (const outer of selected) {
      const inner = selected.find((candidate) => candidate !== outer && strictSubset(candidate.set, outer.set) &&
        !isContiguousSubset(candidate.set, outer.blockIds));
      if (inner !== undefined) { conflict = { outer, inner }; break; }
    }
    if (conflict === undefined) return selected;
    const priority = (item: Candidate): number => item.kind === "loop" ? 4
      : item.kind === "if" || item.kind === "switch" ? 3 : item.kind === "fallback" ? 2 : 1;
    const remove = priority(conflict.outer) > priority(conflict.inner) ? conflict.inner : conflict.outer;
    selected.splice(selected.indexOf(remove), 1);
  }
}

function isContiguousSubset(subset: ReadonlySet<string>, orderedSuperset: readonly string[]): boolean {
  const positions = orderedSuperset.map((id, index) => subset.has(id) ? index : -1).filter((index) => index >= 0);
  return positions.length === 0 || positions.at(-1)! - positions[0]! + 1 === positions.length;
}

function candidate(fn: SirFunction, kind: Candidate["kind"], status: Candidate["status"], blockIds: readonly string[],
                   headerBlockId: string | null, joinBlockId: string | null, arms: readonly RegionArm[],
                   continueEdgeIds: readonly string[], breakEdgeIds: readonly string[], reason: string): Candidate {
  const stableBlocks = fn.blocks.map((item) => item.blockId).filter((id) => blockIds.includes(id));
  const anchor = headerBlockId ?? stableBlocks[0] ?? "empty";
  return { regionId: `${fn.functionId}:region:${kind}:${anchor}`, kind, status, blockIds: stableBlocks,
    set: new Set(stableBlocks), headerBlockId, joinBlockId, arms, continueEdgeIds, breakEdgeIds, reason };
}

function materializeRegions(candidates: readonly Candidate[], order: readonly string[],
                            position: ReadonlyMap<string, number>): RecoveredRegion[] {
  return candidates.map((item) => {
    const children = candidates.filter((other) => other !== item && strictSubset(other.set, item.set) &&
      !candidates.some((middle) => middle !== item && middle !== other && strictSubset(other.set, middle.set) &&
        strictSubset(middle.set, item.set)));
    const childBlocks = new Set(children.flatMap((child) => [...child.set]));
    const ownBlocks = order.filter((id) => item.set.has(id) && !childBlocks.has(id));
    return { regionId: item.regionId, kind: item.kind, status: item.status, blockIds: item.blockIds,
      headerBlockId: item.headerBlockId, joinBlockId: item.joinBlockId,
      items: layoutItems(order, children, ownBlocks, position), arms: item.arms,
      continueEdgeIds: item.continueEdgeIds, breakEdgeIds: item.breakEdgeIds, reason: item.reason };
  });
}

function layoutItems(order: readonly string[], regions: readonly { readonly regionId: string; readonly blockIds: readonly string[] }[],
                     blocks: readonly string[], position: ReadonlyMap<string, number>): StructureItem[] {
  return [...regions.map((region) => ({ kind: "region" as const, id: region.regionId,
      at: Math.min(...region.blockIds.map((id) => position.get(id) ?? order.length)) })),
    ...blocks.map((id) => ({ kind: "block" as const, id, at: position.get(id) ?? order.length }))]
    .sort((a, b) => a.at - b.at || compareText(a.id, b.id)).map(({ kind, id }) => ({ kind, id }));
}

function classifyTransfer(edge: ImportedEdge, facts: FunctionAnalysisFacts,
                          regions: readonly RecoveredRegion[]): StructuredTransfer {
  const analysis = facts.edges.find((item) => item.edgeId === edge.edgeId)!;
  const containingLoops = regions.filter((region) => region.kind === "loop" && region.blockIds.includes(edge.fromBlockId))
    .sort((a, b) => a.blockIds.length - b.blockIds.length);
  const loop = containingLoops[0];
  if (loop !== undefined && edge.toBlockId === loop.headerBlockId &&
      (edge.fromBlockId !== loop.headerBlockId || facts.naturalLoops.some((item) =>
        item.headerBlockId === loop.headerBlockId && item.backEdgeIds.includes(edge.edgeId)))) {
    return transfer(edge, "continue", loop.regionId, "natural-loop");
  }
  if (loop !== undefined && edge.fromBlockId === loop.headerBlockId && loop.blockIds.includes(edge.toBlockId)) {
    return transfer(edge, "loop-body", loop.regionId, "natural-loop");
  }
  if (loop !== undefined && !loop.blockIds.includes(edge.toBlockId)) {
    return transfer(edge, edge.fromBlockId === loop.headerBlockId ? "loop-exit" : "break", loop.regionId, "natural-loop");
  }
  const branch = regions.find((region) => (region.kind === "if" || region.kind === "switch") &&
    region.headerBlockId === edge.fromBlockId && region.arms.some((armItem) => armItem.edgeIds.includes(edge.edgeId)));
  if (branch?.kind === "if") return transfer(edge,
    branch.arms.find((item) => item.edgeIds.includes(edge.edgeId))?.kind === "true" ? "if-true" : "if-false",
    branch.regionId, "structured-region");
  if (branch?.kind === "switch") return transfer(edge, "switch-case", branch.regionId, "structured-region");
  if (analysis.kind === "exception") return transfer(edge, "exception", null, "analysis");
  if (analysis.kind === "resume") return transfer(edge, "resume", null, "analysis");
  if (analysis.kind === "unconditional" || analysis.kind === "fallthrough") return transfer(edge, "next", null, "analysis");
  return transfer(edge, "unclassified", null, "insufficient-evidence");
}

function transfer(edge: ImportedEdge, kind: StructuredTransfer["kind"], regionId: string | null,
                  evidence: StructuredTransfer["evidence"]): StructuredTransfer {
  return { edgeId: edge.edgeId, fromBlockId: edge.fromBlockId, toBlockId: edge.toBlockId, kind, regionId, evidence };
}

function collectArm(fn: SirFunction, entry: string, join: string, header: string,
                    facts: ReadonlyMap<string, FunctionAnalysisFacts["blocks"][number]>): Set<string> | null {
  if (entry === join) return new Set();
  const result = new Set<string>(); const pending = [entry];
  while (pending.length > 0) {
    const id = pending.pop()!;
    if (id === join) continue;
    if (id === header || result.has(id)) continue;
    const block = facts.get(id);
    if (block === undefined || !block.reachable || !block.dominatorBlockIds.includes(header) ||
        !block.postDominatorBlockIds.includes(join)) return null;
    result.add(id);
    for (const edge of outgoingEdges(fn, id)) {
      if (edge.kind === "exception" || edge.kind === "resume") return null;
      pending.push(edge.toBlockId);
    }
  }
  return result;
}

function outgoingEdges(fn: SirFunction, blockId: string): ImportedEdge[] {
  return fn.edges.filter((edge) => edge.fromBlockId === blockId)
    .sort((a, b) => a.successorIndex - b.successorIndex || compareText(a.edgeId, b.edgeId));
}
function arm(kind: RegionArm["kind"], entryBlockId: string, edgeIds: readonly string[], blockIds: readonly string[]): RegionArm {
  return { kind, entryBlockId, edgeIds, blockIds };
}
function disjoint(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return [...left].every((item) => !right.has(item));
}
function pairwiseDisjoint(sets: readonly ReadonlySet<string>[]): boolean {
  return sets.every((left, index) => sets.slice(index + 1).every((right) => disjoint(left, right)));
}
function strictSubset(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left.size < right.size && [...left].every((item) => right.has(item));
}
function compatibleSets(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return disjoint(left, right) || [...left].every((item) => right.has(item)) || [...right].every((item) => left.has(item));
}
function uniqueTargets(edges: readonly ImportedEdge[]): string[] { return [...new Set(edges.map((item) => item.toBlockId))]; }

export function computeStructureCoverage(functions: readonly FunctionStructure[]): StructureCoverage {
  const regions = functions.flatMap((item) => item.regions); const transfers = functions.flatMap((item) => item.transfers);
  const degraded = regions.filter((item) => item.status === "degraded");
  return { functions: functions.length,
    blocks: functions.reduce((count, item) => count + leafBlocks(item.body, item.regions).length, 0),
    edges: transfers.length, sequences: regions.filter((item) => item.kind === "sequence").length,
    ifs: regions.filter((item) => item.kind === "if").length,
    switches: regions.filter((item) => item.kind === "switch").length,
    loops: regions.filter((item) => item.kind === "loop").length, degradedRegions: degraded.length,
    degradedBlocks: new Set(degraded.flatMap((item) => item.blockIds)).size,
    unclassifiedTransfers: transfers.filter((item) => item.kind === "unclassified").length };
}

function leafBlocks(items: readonly StructureItem[], regions: readonly RecoveredRegion[]): string[] {
  const byId = new Map(regions.map((item) => [item.regionId, item]));
  return items.flatMap((item): string[] => item.kind === "block" ? [item.id] : leafBlocks(byId.get(item.id)?.items ?? [], regions));
}
