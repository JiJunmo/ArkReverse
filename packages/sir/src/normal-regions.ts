import { analyzeFunction, analyzeRegionPostDominators } from "./analyze-cfg.js";
import type { SirFunction } from "./model.js";

export type NormalRegionItem =
  | { kind: "block"; blockId: string }
  | { kind: "finally"; regionId: string; body: NormalRegionItem[]; cleanup: NormalRegionItem[]; operationIds: string[];
      /** Original returns already carry their cleanup and bypass this epilogue. */
      preserveReturnBypass?: boolean }
  | { kind: "copies"; edgeId: string }
  | { kind: "if"; blockId: string; yes: NormalRegionItem[]; no: NormalRegionItem[] }
  | { kind: "loop"; regionId: string; body: NormalRegionItem[] }
  | { kind: "break" | "continue"; regionId: string }
  | { kind: "state"; regionId: string; blockId: string }
  | { kind: "dispatch"; regionId: string; entryBlockId: string; cases: { blockId: string; body: NormalRegionItem[] }[] };
export interface NormalRegionPlan {
  readonly items: readonly NormalRegionItem[];
  readonly loopCount: number;
  readonly localDispatcherCount: number;
  readonly expandedBlockCount: number;
}
export type RegionExitCompletion =
  | { readonly kind: "normal"; readonly continuesTo: string | null }
  | { readonly kind: "return" }
  | { readonly kind: "throw" }
  | { readonly kind: "break"; readonly targetRegionId: string; readonly continuesTo: string | null }
  | { readonly kind: "continue"; readonly targetRegionId: string };
export interface NormalRegionOptions {
  readonly exitCompletions?: ReadonlyMap<string, RegionExitCompletion>;
  readonly enclosingRegionIds?: ReadonlySet<string>;
}
interface Region {
  id: string; kind: "loop" | "dispatch"; header: string; members: Set<string>;
  parent: Region | null; children: Region[]; join: string | null;
  post: ReadonlyMap<string, string | null>;
  dag: ReadonlyMap<string, readonly string[]>;
}
interface Path { items: NormalRegionItem[]; falls: boolean }

/** A bounded, AST-free proof plan for ordinary control flow. Exception and resume edges remain
 * with the reviewed exception backend. No source operation is emitted before the entire plan
 * succeeds, so failed speculation cannot leak source mappings or declarations into fallback. */
export function planNormalRegions(fn: SirFunction,
  selectedEdgeByBlock: ReadonlyMap<string, string> = new Map(),
  ignoredEdges: ReadonlySet<string> = new Set(), regionPrefix = "region",
  onReject?: (reason: string) => void,
  options?: NormalRegionOptions): NormalRegionPlan | null {
  const reject = (reason: string) => { onReject?.(reason); return null; };
  if (!fn.entryBlockId) return reject("normal-missing-entry");
  if (fn.blocks.length > 1800) return reject("normal-block-budget");
  const outgoing = new Map(fn.blocks.map(block => [block.blockId, [] as SirFunction["edges"][number][]]));
  for (const edge of fn.edges) {
    const selected = selectedEdgeByBlock.get(edge.fromBlockId);
    if (!ignoredEdges.has(edge.edgeId) && (selected === undefined || selected === edge.edgeId))
      outgoing.get(edge.fromBlockId)?.push(edge);
  }
  const reachable = new Set<string>(), pending = [fn.entryBlockId];
  while (pending.length) {
    const id = pending.pop()!;
    if (reachable.has(id)) continue;
    const edges = outgoing.get(id); if (!edges) return reject("normal-missing-block");
    if (edges.some(e => e.kind === "exception" || e.kind === "resume")) return reject("normal-exception-or-resume-edge");
    if (edges.length > 2 || edges.length === 2 && (!edges.some(e => e.kind === "true") || !edges.some(e => e.kind === "false")))
      return reject("normal-branch-shape");
    reachable.add(id); pending.push(...edges.map(e => e.toBlockId));
  }
  const normalEdges = [...reachable].flatMap(id => outgoing.get(id)!);
  // Topology analysis does not need value liveness or operation payloads.
  const facts = analyzeFunction({ ...fn, blocks: fn.blocks.filter(b => reachable.has(b.blockId)).map(b => ({ ...b, operationIds: [] })),
    edges: normalEdges, values: [], operations: [], parameterValueIds: [] });
  const opaque = facts.sccs.filter(s => s.classification === "irreducible-loop-region");
  const regions: Region[] = [];
  for (const scc of opaque) regions.push({ id: `${regionPrefix}${regions.length}`, kind: "dispatch", header: scc.blockIds[0]!,
    members: new Set(scc.blockIds), parent: null, children: [], join: null, post: new Map(), dag: new Map() });
  for (const loop of facts.naturalLoops) {
    if (opaque.some(s => loop.blockIds.some(id => s.blockIds.includes(id)))) continue;
    regions.push({ id: `${regionPrefix}${regions.length}`, kind: "loop", header: loop.headerBlockId,
      members: new Set(loop.blockIds), parent: null, children: [], join: null, post: new Map(), dag: new Map() });
  }
  // Only laminar, single-entry natural loops can be emitted as nested language loops.
  for (const r of regions) {
    for (const other of regions) if (r !== other && [...r.members].some(id => other.members.has(id)) &&
      ![...r.members].every(id => other.members.has(id)) && ![...other.members].every(id => r.members.has(id))) return reject("normal-crossing-regions");
    if (r.kind === "loop" && normalEdges.some(e => !r.members.has(e.fromBlockId) && r.members.has(e.toBlockId) && e.toBlockId !== r.header))
      return reject("normal-multiple-loop-entries");
    r.parent = regions.filter(p => p !== r && p.members.size > r.members.size && [...r.members].every(id => p.members.has(id)))
      .sort((a, b) => a.members.size - b.members.size)[0] ?? null;
    r.parent?.children.push(r);
  }
  const root: Region = { id: "root", kind: "loop", header: fn.entryBlockId, members: reachable,
    parent: null, children: regions.filter(r => !r.parent), join: null, post: new Map(), dag: new Map() };
  const childAt = (scope: Region, id: string) => scope.children.find(r => r.members.has(id));
  const exit = "\0exit";
  for (const scope of [root, ...regions.filter(r => r.kind === "loop")]) {
    const representative = (id: string) => !scope.members.has(id) ? exit : childAt(scope, id)?.header ?? id;
    const nodes = [...scope.members].filter(id => !childAt(scope, id) || childAt(scope, id)!.header === id);
    const successors = new Map<string, string[]>();
    for (const id of nodes) {
      const child = scope.children.find(r => r.header === id);
      const edges = child ? normalEdges.filter(e => child.members.has(e.fromBlockId) && !child.members.has(e.toBlockId)) : outgoing.get(id)!;
      const targets = edges.map(e => scope !== root && e.toBlockId === scope.header ? exit : representative(e.toBlockId));
      if (child && [...child.members].some(b => outgoing.get(b)!.length === 0)) targets.push(exit);
      successors.set(id, [...new Set(targets)]);
    }
    const visited = new Set<string>(), visiting = new Set<string>();
    const acyclic = (id: string): boolean => {
      if (id === exit || visited.has(id)) return true;
      if (visiting.has(id)) return false;
      visiting.add(id);
      for (const next of successors.get(id) ?? []) if (!acyclic(next)) return false;
      visiting.delete(id); visited.add(id); return true;
    };
    if (!nodes.every(acyclic)) return reject("normal-unpartitioned-cycle");
    scope.dag = successors;
    scope.post = analyzeRegionPostDominators(nodes, successors);
    for (const child of scope.children) child.join = scope.post.get(child.header) ?? null;
  }
  const opKindById = new Map(fn.operations.map(op => [op.operationId, op.kind]));
  const blockById = new Map(fn.blocks.map(b => [b.blockId, b]));
  const exitCompletionOf = (blockId: string): RegionExitCompletion | null => {
    const explicit = options?.exitCompletions?.get(blockId);
    if (explicit !== undefined) return explicit;
    const blk = blockById.get(blockId);
    if (!blk || blk.operationIds.length === 0) return null;
    for (let i = blk.operationIds.length - 1; i >= 0; i--) {
      const kind = opKindById.get(blk.operationIds[i]!);
      if (kind === "Control.Return" || kind === "Control.ReturnUndefined") return { kind: "return" };
      if (kind === "Control.Throw") return { kind: "throw" };
    }
    return null;
  };
  const leavesBranchAbruptly = (completion: RegionExitCompletion | null, scope: Region, active: readonly Region[]): boolean => {
    if (completion === null) return false;
    switch (completion.kind) {
      case "normal":
        return false;
      case "return":
      case "throw":
        return true;
      case "break": {
        const validTarget = active.some(r => r.id === completion.targetRegionId) ||
          Boolean(options?.enclosingRegionIds?.has(completion.targetRegionId));
        if (!validTarget) return false;
        return completion.continuesTo === null || !scope.members.has(completion.continuesTo);
      }
      case "continue":
        return active.some(r => r.kind === "loop" && r.id === completion.targetRegionId) ||
          Boolean(options?.enclosingRegionIds?.has(completion.targetRegionId));
    }
  };
  const findSharedSingleEntryJoin = (scope: Region, targetA: string, targetB: string,
    stop: string | null, active: readonly Region[]): string | null => {
    const rep = (nodeId: string): string | null => {
      if (!scope.members.has(nodeId) || active.some(r => r.header === nodeId)) return null;
      return childAt(scope, nodeId)?.header ?? nodeId;
    };
    const startA = rep(targetA), startB = rep(targetB);
    if (startA === null || startB === null || startA === startB) return null;
    const stopRep = stop === null ? null : rep(stop);
    const reach = (start: string, barrier: string | null): Set<string> => {
      const seen = new Set<string>(), work = [start];
      while (work.length) {
        const cur = work.pop()!;
        if (cur === exit || seen.has(cur) || active.some(r => r.header === cur)) continue;
        seen.add(cur);
        if (cur === barrier || cur === stopRep) continue;
        for (const next of scope.dag.get(cur) ?? []) work.push(next);
      }
      return seen;
    };
    const reachA = reach(startA, null), reachB = reach(startB, null);
    const shared = [...reachA].filter(node =>
      reachB.has(node) && node !== stopRep && scope.members.has(node) && !active.some(r => r.header === node));
    if (shared.length === 0) return null;
    const sharedSet = new Set(shared);
    const hasSharedPred = new Set<string>();
    for (const node of shared) {
      for (const next of scope.dag.get(node) ?? []) {
        if (sharedSet.has(next)) hasSharedPred.add(next);
      }
    }
    const entries = shared.filter(node => !hasSharedPred.has(node));
    if (entries.length !== 1) return null;
    const join = entries[0]!;
    const joinChild = childAt(scope, join);
    if (joinChild && joinChild.kind !== "loop") return null;
    if (join === stop || !scope.members.has(join) || active.some(r => r.header === join)) return null;
    const beforeA = reach(startA, join), beforeB = reach(startB, join);
    if (stopRep !== null && (beforeA.has(stopRep) || beforeB.has(stopRep))) return null;
    for (const node of beforeA) {
      if (node !== join && beforeB.has(node)) return null;
    }
    // Every path inside either arm that does not reach `join` must end at an
    // explicit abrupt completion for the current active region stack, never a
    // normal/fallthrough boundary or an unproven empty block.
    const allNonJoinExitsAbrupt = (armNodes: ReadonlySet<string>): boolean => {
      for (const node of armNodes) {
        if (node === join) continue;
        const child = childAt(scope, node);
        if (child) {
          if (child.join === null) return false;
          const childJoinRep = childAt(scope, child.join)?.header ?? child.join;
          if (childJoinRep !== join && !armNodes.has(childJoinRep)) return false;
        }
        const rawBlocks = child ? [...child.members] : [node];
        for (const blkId of rawBlocks) {
          const outs = outgoing.get(blkId) ?? [];
          if (outs.length === 0) {
            if (!leavesBranchAbruptly(exitCompletionOf(blkId), scope, active)) return false;
            continue;
          }
          for (const edge of outs) {
            const target = edge.toBlockId;
            if (child && child.members.has(target)) continue;
            if (active.some(r => r.kind === "loop" && r.header === target)) continue;
            if (scope !== root && target === scope.header) continue;
            if (!scope.members.has(target)) {
              if (scope !== root && target === scope.join) continue;
              return false;
            }
            const repTarget = childAt(scope, target)?.header ?? target;
            if (repTarget === join || armNodes.has(repTarget)) continue;
            return false;
          }
        }
      }
      return true;
    };
    if (!allNonJoinExitsAbrupt(beforeA) || !allNonJoinExitsAbrupt(beforeB)) return null;
    return join;
  };
  let expanded = 0;
  const covered = new Set<string>(), budget = Math.min(12000, Math.max(256, reachable.size * 6));
  class Unproven extends Error {}
  const block = (id: string): NormalRegionItem => {
    if (++expanded > budget) throw new Unproven();
    covered.add(id); return { kind: "block", blockId: id };
  };
  const copies = (id: string): NormalRegionItem => ({ kind: "copies", edgeId: id });
  const path = (start: string | null, stop: string | null, scope: Region, active: Region[], initial = false): Path => {
    const items: NormalRegionItem[] = [], seen = new Set<string>();
    let id = start;
    while (id !== null && id !== stop) {
      const current = active.at(-1);
      const loop = [...active].reverse().find(r => r.kind === "loop" && r.header === id);
      if (loop && !initial) { items.push({ kind: "continue", regionId: loop.id }); return { items, falls: false }; }
      initial = false;
      if (seen.has(id)) throw new Unproven(); seen.add(id);
      if (current && !current.members.has(id)) {
        if (id === current.join) { items.push({ kind: "break", regionId: current.id }); return { items, falls: false }; }
        const outer = path(id, current.join, current.parent ?? root, active.slice(0, -1));
        items.push(...outer.items);
        if (outer.falls) items.push({ kind: "break", regionId: current.id });
        return { items, falls: false };
      }
      const child = childAt(scope, id);
      if (child) {
        if (child.kind === "loop") {
          if (id !== child.header) throw new Unproven();
          const body = path(id, null, child, [...active, child], true);
          items.push({ kind: "loop", regionId: child.id, body: body.items });
        } else {
          const cases = [...child.members].map(caseId => {
            const edges = outgoing.get(caseId)!;
            const transition = (edge: typeof edges[number]): NormalRegionItem[] => [copies(edge.edgeId),
              ...(child.members.has(edge.toBlockId) ? [{ kind: "state" as const, regionId: child.id, blockId: edge.toBlockId }] :
                path(edge.toBlockId, null, child, [...active, child]).items)];
            const body = [block(caseId)];
            if (edges.length === 1) body.push(...transition(edges[0]!));
            else if (edges.length === 2) body.push({ kind: "if", blockId: caseId,
              yes: transition(edges.find(e => e.kind === "true")!), no: transition(edges.find(e => e.kind === "false")!) });
            return { blockId: caseId, body };
          });
          items.push({ kind: "dispatch", regionId: child.id, entryBlockId: id, cases });
        }
        id = child.join; continue;
      }
      items.push(block(id));
      const edges = outgoing.get(id)!;
      if (edges.length === 0) return { items, falls: false };
      if (edges.length === 1) { items.push(copies(edges[0]!.edgeId)); id = edges[0]!.toBlockId; continue; }
      const candidate = scope.post.get(id) ?? null;
      let join = candidate !== null && scope.members.has(candidate) && !active.some(r => r.header === candidate) ? candidate : stop;
      const yesEdge = edges.find(e => e.kind === "true")!, noEdge = edges.find(e => e.kind === "false")!;
      if (join === stop) {
        const sharedJoin = findSharedSingleEntryJoin(scope, yesEdge.toBlockId, noEdge.toBlockId, stop, active);
        if (sharedJoin !== null) join = sharedJoin;
      }
      const arm = (edge: typeof edges[number]) => {
        const result = path(edge.toBlockId, join, scope, active);
        return { items: [copies(edge.edgeId), ...result.items], falls: result.falls };
      };
      const yes = arm(yesEdge), no = arm(noEdge);
      items.push({ kind: "if", blockId: id, yes: yes.items, no: no.items });
      if (!yes.falls && !no.falls) return { items, falls: false };
      id = join;
    }
    return { items, falls: id === stop && stop !== null };
  };
  try {
    const result = path(fn.entryBlockId, null, root, []);
    if (covered.size !== reachable.size) return reject("normal-uncovered-blocks");
    return { items: result.items, loopCount: regions.filter(r => r.kind === "loop").length,
      localDispatcherCount: opaque.length, expandedBlockCount: expanded };
  } catch (error) {
    if (error instanceof RangeError) return reject("normal-recursion-budget");
    if (error instanceof Unproven) return reject("normal-unproven-region");
    throw error;
  }
}
