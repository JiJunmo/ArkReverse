import { planNormalRegions, type NormalRegionPlan } from "./normal-regions.js";
import type { SirBlock, SirFunction } from "./model.js";

type Edge = SirFunction["edges"][number];
interface Node { block: SirBlock; entryOriginal: string; originals: ReadonlySet<string> }
export interface ProtectedRegion {
  readonly body: NormalRegionPlan;
  readonly handler: NormalRegionPlan;
  readonly catchValueId: string;
  readonly catchEdgeIds: readonly string[];
}
export interface ProtectedRegionPlan {
  readonly flow: NormalRegionPlan;
  readonly regions: ReadonlyMap<string, ProtectedRegion>;
  readonly syntheticBlocks: ReadonlySet<string>;
}

/** Collapse provable single-entry catch regions before structuring the remaining normal graph.
 * Original edge IDs survive in the subplans so every normal edge still performs its own copies. */
export function planProtectedRegions(fn: SirFunction, ignored: ReadonlySet<string>, selected: ReadonlyMap<string, string>,
  mergeCatch: (edgeIds: readonly string[], handler: string) => string | undefined,
  onReject?: (reason: string) => void): ProtectedRegionPlan | null {
  const reject = (reason: string) => { onReject?.(reason); return null; };
  const tables = fn.exceptionRegions;
  if (!fn.entryBlockId || !tables?.length) return reject("protected-no-exception-table");
  if (tables.length > 24 || fn.blocks.length > 1800) return reject("protected-region-budget");
  let edges = fn.edges.filter(edge => !ignored.has(edge.edgeId) &&
    (edge.kind === "exception" || !selected.has(edge.fromBlockId) || selected.get(edge.fromBlockId) === edge.edgeId));
  const operations = new Map(fn.operations.map(operation => [operation.operationId, operation]));
  const reachable = new Set<string>(), pending = [fn.entryBlockId];
  while (pending.length) {
    const current = pending.pop()!;
    if (reachable.has(current)) continue;
    reachable.add(current);
    for (const edge of edges) if (edge.fromBlockId === current) pending.push(edge.toBlockId);
  }
  edges = edges.filter(edge => reachable.has(edge.fromBlockId));
  if (!edges.some(edge => edge.kind === "exception")) return reject("protected-no-effective-handler");
  if (edges.some(edge => edge.kind === "resume")) return reject("protected-resume-edge");
  const nodes = new Map(fn.blocks.filter(block => reachable.has(block.blockId)).map(block =>
    [block.blockId, { block, entryOriginal: block.blockId, originals: new Set([block.blockId]) }] as [string, Node]));
  const regions = new Map<string, ProtectedRegion>(), syntheticBlocks = new Set<string>();
  let entry = fn.entryBlockId, serial = 0, expanded = 0;
  const budget = Math.min(12000, Math.max(256, nodes.size * 8));
  const allBlockIds = new Set(fn.blocks.map(block => block.blockId));
  const allEdgeIds = new Set(fn.edges.map(edge => edge.edgeId));
  const fresh = (kind: "block" | "edge") => {
    const used = kind === "block" ? allBlockIds : allEdgeIds;
    let id: string;
    do { id = `__ark_protected_${kind}_${serial++}`; } while (used.has(id));
    used.add(id); return id;
  };
  const subplan = (ids: ReadonlySet<string>, start: string, exit: string | undefined, boundary: string | undefined): NormalRegionPlan | null => {
    const blocks = [...ids].map(id => nodes.get(id)!.block);
    if (boundary !== undefined) blocks.push({ ...nodes.get(exit!)!.block, blockId: boundary, operationIds: [] });
    const links = edges.filter(edge => ids.has(edge.fromBlockId) && edge.kind !== "exception")
      .map(edge => boundary !== undefined && edge.toBlockId === exit ? { ...edge, toBlockId: boundary } : edge);
    return planNormalRegions({ ...fn, entryBlockId: start, blocks, edges: links }, new Map(), new Set(), `protected${serial++}_region`);
  };
  const sortedTables = [...tables].sort((a, b) => a.protectedBlockIds.length - b.protectedBlockIds.length);
  const blocksById = new Map(fn.blocks.map(block => [block.blockId, block]));
  const exceptionalBlocks = new Set(fn.edges.filter(edge => edge.kind === "exception" || edge.kind === "resume")
    .flatMap(edge => [edge.fromBlockId, edge.toBlockId]));
  const handlerEntries = new Set(tables.map(table => table.handlerBlockId));
  const jumpOps = new Set(["Core.Nop", "Control.Jump"]);
  const registerTailKinds = new Set([...jumpOps, "Core.Phi", "Core.Move"]);
  const relayOps = new Set([...jumpOps, "Core.Move", "Literal.Hole"]);
  const joinRelayOps = new Set([...relayOps, "Core.Phi"]);
  const onlyNeutralOperations = (block: SirBlock, allowed: ReadonlySet<string>): boolean => block.operationIds.every(id => {
    const op = operations.get(id);
    return !!op && op.semanticStatus === "lowered" && allowed.has(op.kind) &&
      !op.effects.mayThrow && !op.effects.mayInvokeUserCode && !op.effects.maySuspend &&
      !op.effects.allocatesIdentity && (!op.effects.orderBarrier || op.kind === "Control.Jump") &&
      !op.effects.reads.length && !op.effects.writes.length;
  });
  const transparentHandlerTail = (blockId: string): boolean => {
    const block = blocksById.get(blockId);
    return !!block && block.successorEdgeIds.length === 1 && !exceptionalBlocks.has(blockId) && !handlerEntries.has(blockId) &&
      onlyNeutralOperations(block, registerTailKinds);
  };
  for (const table of sortedTables) {
    if (!table.catchAll || !table.entryBlockId || !table.handlerBlockId) continue;
    const coverage = new Set(table.protectedBlockIds), body = new Set<string>();
    let partial = false, crossesTransparentTail = false;
    let bodyEntry: string | undefined, handlerEntry: string | undefined;
    for (const [id, node] of nodes) {
      const originals = [...node.originals];
      if (originals.some(block => coverage.has(block))) {
        const outside = originals.filter(block => !coverage.has(block));
        // An already structured inner handler can end with register copies just
        // beyond an enclosing exception range. These cannot enter a catch.
        if (outside.length && (!regions.has(id) || !coverage.has(node.entryOriginal) ||
            !outside.every(transparentHandlerTail))) { partial = true; break; }
        if (outside.length) crossesTransparentTail = true;
        body.add(id);
      }
      if (node.entryOriginal === table.entryBlockId) bodyEntry = id;
      if (node.entryOriginal === table.handlerBlockId) handlerEntry = id;
    }
    if (partial || !bodyEntry || !handlerEntry || !body.has(bodyEntry) || body.has(handlerEntry)) continue;
    const outgoing = edges.filter(edge => body.has(edge.fromBlockId));
    const catches = outgoing.filter(edge => edge.kind === "exception");
    if (!catches.length || catches.some(edge => edge.toBlockId !== handlerEntry)) continue;
    const throwableBlocks = new Set(catches.map(edge => edge.fromBlockId));
    // A catch route is meaningful only for an identified throw site. Nested proven
    // regions account for their own exceptions and may expose an outer throw edge.
    if ([...body].some(id => !throwableBlocks.has(id) && !regions.has(id) &&
        nodes.get(id)!.block.operationIds.some(op => operations.get(op)?.effects.mayThrow))) continue;
    const catchValueId = mergeCatch(catches.map(edge => edge.edgeId), table.handlerBlockId);
    if (!catchValueId) continue;
    const normalExits = new Set(outgoing.filter(edge => edge.kind !== "exception" && !body.has(edge.toBlockId)).map(edge => edge.toBlockId));
    const enclosing = sortedTables.filter(other => other !== table &&
      other.protectedBlockIds.length > coverage.size && [...coverage].every(id => other.protectedBlockIds.includes(id)))
      .map(other => new Set(other.protectedBlockIds));
    // A compiler jump immediately after the protected range often skips over the catch.
    // Within an enclosing try, also absorb non-throwing completion relay setup.
    // At the top level, leave the setup separate for cleanup recovery.
    const relayTransfer = (target: string, allowed: ReadonlySet<string>): Edge | undefined => {
      if (target === handlerEntry || body.has(target) || regions.has(target) || handlerEntries.has(target)) return;
      const node = nodes.get(target)!;
      const transfers = edges.filter(edge => edge.fromBlockId === target);
      if (transfers.length !== 1 || transfers[0]!.kind === "exception" ||
          enclosing.some(outer => [...node.originals].some(id => !outer.has(id))) ||
          !onlyNeutralOperations(node.block, allowed) ||
          edges.some(edge => edge.toBlockId === target && !body.has(edge.fromBlockId))) return;
      return transfers[0];
    };
    // Normalize private trampolines before counting continuations. Keeping each
    // trampoline in the plan retains its original incoming and outgoing copies.
    let advanced: boolean;
    do {
      advanced = false;
      for (const target of normalExits) {
        const transfer = relayTransfer(target, enclosing.length ? relayOps : jumpOps);
        if (!transfer) continue;
        body.add(target);
        normalExits.delete(target);
        normalExits.add(transfer.toBlockId);
        advanced = true;
      }
    } while (advanced);
    if (normalExits.size > 1) continue;
    let exit = normalExits.values().next().value;
    if (exit !== undefined && body.has(exit)) continue;
    // Some builds share the final void return between the normal path and an
    // empty catch. Keep that block outside the region, after both edge copies.
    const sharedReturn = exit === handlerEntry;
    if (sharedReturn) {
      const caught = fn.values.find(value => value.valueId === catchValueId);
      const epilogue = nodes.get(handlerEntry)!.block.operationIds.map(id => operations.get(id)?.kind);
      if (!caught || caught.userOperationIds.length || regions.has(handlerEntry) ||
          epilogue.at(-1) !== "Control.ReturnUndefined" ||
          epilogue.some(kind => !["Core.Phi", "Core.CatchPhi", "Core.Nop", "Core.Move", "Literal.Undefined", "Control.ReturnUndefined"].includes(kind ?? ""))) continue;
    }
    const walkHandler = () => {
      const handler = new Set<string>(), queue = [handlerEntry];
      while (queue.length) {
        const block = queue.pop()!;
        if (block === exit || handler.has(block)) continue;
        if (body.has(block)) return { handler, crossesBody: true };
        handler.add(block);
        for (const edge of edges) if (edge.fromBlockId === block && edge.kind !== "exception") queue.push(edge.toBlockId);
      }
      return { handler, crossesBody: false };
    };
    let { handler, crossesBody } = walkHandler();
    // After including a transparent tail of an inner handler, the enclosing
    // region can reach the catch's shared suffix through a private completion
    // relay. Phi bindings here are supplied by the original incoming edges.
    if (crossesTransparentTail && exit !== undefined && !crossesBody) {
      const relay = relayTransfer(exit, joinRelayOps);
      if (relay && relay.toBlockId !== handlerEntry && handler.has(relay.toBlockId)) {
        body.add(exit);
        exit = relay.toBlockId;
        ({ handler, crossesBody } = walkHandler());
      }
    }
    if (crossesBody || !handler.size && !sharedReturn) continue;
    const members = new Set([...body, ...handler]);
    if (members.has(entry) && entry !== bodyEntry) continue;
    if (edges.some(edge => members.has(edge.toBlockId) && !members.has(edge.fromBlockId) && edge.toBlockId !== bodyEntry)) continue;
    // The try and its catch must not share ordinary entries. A catch that itself
    // throws may transfer to an enclosing region, never back into this try.
    if (outgoing.some(edge => edge.kind !== "exception" && handler.has(edge.toBlockId)) ||
        edges.some(edge => handler.has(edge.fromBlockId) && members.has(edge.toBlockId) && edge.kind === "exception")) continue;
    const boundary = exit === undefined ? undefined : fresh("block");
    const bodyPlan = subplan(body, bodyEntry, exit, boundary);
    const handlerPlan = sharedReturn ? { items: [], loopCount: 0, localDispatcherCount: 0, expandedBlockCount: 0 }
      : subplan(handler, handlerEntry, exit, boundary);
    if (!bodyPlan || !handlerPlan) continue;
    expanded += bodyPlan.expandedBlockCount + handlerPlan.expandedBlockCount;
    if (expanded > budget) return reject("protected-expansion-budget");
    if (boundary !== undefined) syntheticBlocks.add(boundary);
    const id = fresh("block"), block = nodes.get(bodyEntry)!.block;
    const catchEdgeIds = catches.map(edge => edge.edgeId), consumedCatches = new Set(catchEdgeIds);
    regions.set(id, { body: bodyPlan, handler: handlerPlan, catchValueId, catchEdgeIds });
    const originals = new Set([...members].flatMap(member => [...nodes.get(member)!.originals]));
    for (const member of members) nodes.delete(member);
    nodes.set(id, { block: { ...block, blockId: id, operationIds: [] }, entryOriginal: table.entryBlockId, originals });
    edges = edges.flatMap(edge => {
      if (consumedCatches.has(edge.edgeId)) return [];
      const from = members.has(edge.fromBlockId), to = members.has(edge.toBlockId);
      if (from && to) return [];
      if (from) return edge.kind === "exception" ? [{ ...edge, fromBlockId: id }] : [];
      return [to ? { ...edge, toBlockId: id } : edge];
    });
    if (exit !== undefined) edges.push({ edgeId: fresh("edge"), fromBlockId: id, toBlockId: exit,
      successorIndex: 0, kind: "fallthrough", evidence: "sir-explicit" });
    if (members.has(entry)) entry = id;
  }
  if (!regions.size || edges.some(edge => edge.kind === "exception")) return reject("protected-unmerged-handler");
  const flow = planNormalRegions({ ...fn, entryBlockId: entry, blocks: [...nodes.values()].map(node => node.block), edges },
    new Map(), new Set(), "protectedRoot_region");
  if (!flow) return reject("protected-unstructured-outer-graph");
  let renderedBlocks = 0;
  const withinBudget = (items: NormalRegionPlan["items"]): boolean => items.every(item => {
    if (item.kind === "block") {
      if (++renderedBlocks > budget) return false;
      const region = regions.get(item.blockId);
      return !region || withinBudget(region.body.items) && withinBudget(region.handler.items);
    }
    if (item.kind === "if") return withinBudget(item.yes) && withinBudget(item.no);
    if (item.kind === "loop") return withinBudget(item.body);
    if (item.kind === "dispatch") return item.cases.every(branch => withinBudget(branch.body));
    return true;
  });
  return withinBudget(flow.items) ? { flow, regions, syntheticBlocks } : reject("protected-expansion-budget");
}
