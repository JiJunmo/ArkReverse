import { analyzeFunction } from "./analyze-cfg.js";
import { reduceSharedFinally } from "./finally-regions.js";
import { planNormalRegions, type NormalRegionPlan, type RegionExitCompletion } from "./normal-regions.js";
import type { SirBlock, SirFunction } from "./model.js";

type Edge = SirFunction["edges"][number];
interface Node { block: SirBlock; entryOriginal: string; originals: ReadonlySet<string> }
export interface ProtectedRegion {
  readonly body: NormalRegionPlan;
  readonly handler: NormalRegionPlan;
  readonly catchValueId: string;
  readonly catchEdgeIds: readonly string[];
}
export interface RegionReductionStep {
  readonly operator: "for-of" | "try-catch" | "try-finally" | "retained" | "sequence" | "if" | "loop" | "local-dispatch" | "normal";
  readonly regionId: string;
  readonly blocks: readonly string[];
  readonly operationIds: readonly string[];
  readonly exits: readonly string[];
  readonly copyEdgeIds?: readonly string[];
  readonly exceptionEdgeIds?: readonly string[];
}
export interface IteratorRegionCandidate {
  readonly header: string; readonly bodyEntry: string; readonly valueBlock: string; readonly exit: string;
  readonly iterableValueId: string; readonly iterationValueId: string;
  readonly members: ReadonlySet<string>; readonly bodyBlocks: ReadonlySet<string>;
  readonly entryEdgeId: string; readonly doneEdgeId: string; readonly repeatEdgeIds: ReadonlySet<string>;
  readonly breakEdgeIds?: ReadonlySet<string>;
  readonly exceptionEdgeIds: ReadonlySet<string>; readonly elidedOperationIds: ReadonlySet<string>;
  readonly protocolOperationIds: readonly string[];
  readonly selectedEdges?: ReadonlyMap<string,string>;
  readonly transferEdgeTargets?: ReadonlyMap<string,string>;
}
export interface IteratorRegion {
  readonly candidate: IteratorRegionCandidate;
  readonly breakBlockId: string | undefined;
  readonly body: NormalRegionPlan;
  readonly transferBlocks?: ReadonlyMap<string, { readonly code: number; readonly target: string }>;
}
export interface RegionWorkgraphPlan {
  readonly flow: NormalRegionPlan;
  readonly regions: ReadonlyMap<string, ProtectedRegion>;
  readonly syntheticBlocks: ReadonlySet<string>;
  readonly exitCompletions?: ReadonlyMap<string, RegionExitCompletion>;
  readonly retained?: ReadonlyMap<string, { readonly entry: string; readonly exit: string | undefined; readonly blocks: readonly string[] }>;
  readonly iterators?: ReadonlyMap<string, IteratorRegion>;
  readonly trace?: readonly RegionReductionStep[];
  readonly elidedOperationIds?: ReadonlySet<string>;
  readonly suppressedValueIds?: ReadonlySet<string>;
  readonly iteratorExitTests?: ReadonlyMap<string, { readonly iteratorRegionId: string; readonly code: number }>;
}

export type ProtectedRegionPlan = RegionWorkgraphPlan;

/** Collapse provable single-entry catch regions before structuring the remaining normal graph.
 * Original edge IDs survive in the subplans so every normal edge still performs its own copies. */
export function planRegionWorkgraph(fn: SirFunction, ignored: ReadonlySet<string>, selected: ReadonlyMap<string, string>,
  mergeCatch: (edgeIds: readonly string[], handler: string) => string | undefined,
  onReject?: (reason: string) => void, candidates: readonly IteratorRegionCandidate[] = [],
  allowNormal = true, loweredProtocolOperationIds: ReadonlySet<string> = new Set()): RegionWorkgraphPlan | null {
  const reject = (reason: string) => { onReject?.(reason); return null; };
  const tables = fn.exceptionRegions ?? [];
  if (!fn.entryBlockId || !allowNormal && !tables.length) return reject("protected-no-exception-table");
  if (tables.length > 64 || fn.blocks.length > 4000) return reject("protected-region-budget");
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
  if (!allowNormal && !edges.some(edge => edge.kind === "exception")) return reject("protected-no-effective-handler");
  if (edges.some(edge => edge.kind === "resume")) return reject("protected-resume-edge");
  const nodes = new Map(fn.blocks.filter(block => reachable.has(block.blockId)).map(block =>
    [block.blockId, { block, entryOriginal: block.blockId, originals: new Set([block.blockId]) }] as [string, Node]));
  const regions = new Map<string, ProtectedRegion>(), syntheticBlocks = new Set<string>();
  const exitCompletions = new Map<string, RegionExitCompletion>();
  const retained = new Map<string, { entry:string;exit:string|undefined;blocks:readonly string[] }>();
  const iterators = new Map<string, IteratorRegion>(), trace: RegionReductionStep[] = [];
  const iteratorExitTests = new Map<string, { iteratorRegionId:string;code:number }>();
  const elidedOperationIds = new Set<string>();
  let entry = fn.entryBlockId, serial = 0, expanded = 0;
  const budget = Math.min(24000, Math.max(512, nodes.size * 12));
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
    return planNormalRegions({ ...fn, entryBlockId: start, blocks, edges: links },
      new Map(), new Set(), `protected${serial++}_region`, undefined, { exitCompletions });
  };
  // Iterator protocols are semantic regions in this same work graph. Their body
  // returns to a synthetic boundary once per iteration; all original edge copies
  // remain attached. The native for-of owns next/done/value and exception close.
  for (const candidate of [...candidates].sort((a,b) => a.members.size-b.members.size)) {
    if ([...candidate.members].some(id => !nodes.has(id))) continue;
    const boundary = fresh("block"); syntheticBlocks.add(boundary);
    const blocks = [...candidate.bodyBlocks].map(id => nodes.get(id)!.block);
    blocks.push({ ...nodes.get(candidate.header)!.block, blockId: boundary, operationIds: [] });
    const breakBlockId = candidate.breakEdgeIds?.size ? fresh("block") : undefined;
    if(breakBlockId) { syntheticBlocks.add(breakBlockId); blocks.push({ ...nodes.get(candidate.header)!.block, blockId: breakBlockId, operationIds: [] }); }
    const transferBlocks=new Map<string,{code:number;target:string}>(),transferForTarget=new Map<string,string>();
    for(const target of new Set(candidate.transferEdgeTargets?.values()??[])) {
      const id=fresh('block');syntheticBlocks.add(id);transferForTarget.set(target,id);
      transferBlocks.set(id,{code:transferBlocks.size+2,target});
      blocks.push({...nodes.get(candidate.header)!.block,blockId:id,operationIds:[]});
    }
    const links = edges.filter(e => candidate.bodyBlocks.has(e.fromBlockId) && !candidate.exceptionEdgeIds.has(e.edgeId) &&
      (!candidate.selectedEdges?.has(e.fromBlockId) || candidate.selectedEdges.get(e.fromBlockId) === e.edgeId))
      .map(e => candidate.repeatEdgeIds.has(e.edgeId) ? { ...e, toBlockId: boundary } :
        candidate.breakEdgeIds?.has(e.edgeId) ? { ...e, toBlockId: breakBlockId! } :
        candidate.transferEdgeTargets?.has(e.edgeId)?{...e,toBlockId:transferForTarget.get(candidate.transferEdgeTargets.get(e.edgeId)!)!}:e);
    const iteratorPrefix = `iterator${serial++}_region`;
    const id = fresh("block");
    exitCompletions.set(boundary, { kind: "normal", continuesTo: candidate.header });
    if (breakBlockId) exitCompletions.set(breakBlockId, { kind: "break", targetRegionId: id, continuesTo: candidate.exit });
    for (const [transferId, transfer] of transferBlocks) {
      exitCompletions.set(transferId, { kind: "break", targetRegionId: id, continuesTo: transfer.target });
    }
    const body = planNormalRegions({ ...fn, entryBlockId: candidate.bodyEntry, blocks, edges: links },
      new Map(), new Set(), iteratorPrefix, undefined, { exitCompletions, enclosingRegionIds: new Set([id]) });
    if (!body) {
      for (const sId of [boundary, ...(breakBlockId ? [breakBlockId] : []), ...transferBlocks.keys()]) {
        syntheticBlocks.delete(sId);
        exitCompletions.delete(sId);
      }
      continue;
    }
    const originals = new Set([...candidate.members].flatMap(member => [...nodes.get(member)!.originals]));
    iterators.set(id, { candidate, body, breakBlockId,...(transferBlocks.size?{transferBlocks}:{}) });
    for (const member of candidate.members) nodes.delete(member);
    nodes.set(id, { block: { ...fn.blocks.find(b => b.blockId === candidate.header)!, blockId: id, operationIds: [] },
      entryOriginal: candidate.header, originals });
    edges = edges.flatMap(edge => {
      const from = candidate.members.has(edge.fromBlockId), to = candidate.members.has(edge.toBlockId);
      if (from) return edge.kind === "exception" && !to && !candidate.exceptionEdgeIds.has(edge.edgeId)
        ? [{ ...edge, fromBlockId: id }] : [];
      return [to ? { ...edge, toBlockId: id } : edge];
    });
    let next=candidate.exit;
    for(const transfer of [...transferBlocks.values()].reverse()) {
      const selector=fresh('block');syntheticBlocks.add(selector);
      nodes.set(selector,{block:{...nodes.get(id)!.block,blockId:selector,operationIds:[]},entryOriginal:selector,originals:new Set()});
      iteratorExitTests.set(selector,{iteratorRegionId:id,code:transfer.code});
      edges.push({edgeId:fresh('edge'),fromBlockId:selector,toBlockId:transfer.target,successorIndex:0,kind:'true',evidence:'sir-explicit'},
        {edgeId:fresh('edge'),fromBlockId:selector,toBlockId:next,successorIndex:1,kind:'false',evidence:'sir-explicit'});
      next=selector;
    }
    edges.push({ edgeId: fresh("edge"), fromBlockId: id, toBlockId: next,
      successorIndex: 0, kind: "fallthrough", evidence: "sir-explicit" });
    candidate.elidedOperationIds.forEach(id => elidedOperationIds.add(id));
    trace.push({ operator: "for-of", regionId: id, blocks: [...originals],
      operationIds: candidate.protocolOperationIds, exits: [...new Set([candidate.exit,...(candidate.transferEdgeTargets?.values()??[])])],
      copyEdgeIds:[candidate.entryEdgeId,candidate.doneEdgeId,...candidate.repeatEdgeIds,...(candidate.breakEdgeIds??[]),...(candidate.transferEdgeTargets?.keys()??[])],
      exceptionEdgeIds: [...candidate.exceptionEdgeIds] });
    if (candidate.members.has(entry)) entry = id;
  }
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
  const returnTailOperation = (id: string): boolean => {
    const op = operations.get(id);
    if (!op) return false;
    if (['Core.Move','Core.Phi','Control.Return','Control.ReturnUndefined','Literal.Undefined'].includes(op.kind) ||
        loweredProtocolOperationIds.has(id)) return true;
    return !op.effects.mayThrow && !op.effects.mayInvokeUserCode && !op.effects.maySuspend &&
      !op.effects.allocatesIdentity && (op.kind.startsWith('Literal.') || op.kind === 'Core.ConstantBits');
  };
  const transparentHandlerTail = (blockId: string): boolean => {
    const block = blocksById.get(blockId);
    const terminalReturn=allowNormal && !!block && block.successorEdgeIds.length===0 &&
      operations.get(block.operationIds.at(-1)??'')?.kind.startsWith('Control.Return') &&
      block.operationIds.every(returnTailOperation);
    if(terminalReturn)return true;
    return !!block && block.successorEdgeIds.length === 1 && !exceptionalBlocks.has(blockId) && !handlerEntries.has(blockId) &&
      onlyNeutralOperations(block, registerTailKinds);
  };
  const reducedTables = new Set<typeof sortedTables[number]>();
  const work = [...sortedTables], queued = new Set(work);
  while (work.length) {
    const table = work.shift()!; queued.delete(table);
    if (reducedTables.has(table)) continue;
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
        if (outside.length && ((!regions.has(id) && !iterators.has(id)) || !coverage.has(node.entryOriginal) ||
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
        nodes.get(id)!.block.operationIds.some(op => operations.get(op)?.effects.mayThrow && !loweredProtocolOperationIds.has(op)))) continue;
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
          (enclosing.some(outer => [...node.originals].some(id => !outer.has(id))) &&
            !onlyNeutralOperations(node.block, registerTailKinds)) ||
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
        const transfer = relayTransfer(target, enclosing.length ? relayOps : allowNormal ? registerTailKinds : jumpOps);
        if (!transfer) continue;
        body.add(target);
        normalExits.delete(target);
        normalExits.add(transfer.toBlockId);
        advanced = true;
      }
    } while (advanced);
    if(allowNormal && normalExits.size > 1) for(const target of [...normalExits]) {
      const node=nodes.get(target);if(!node||regions.has(target)||iterators.has(target)||handlerEntries.has(target))continue;
      const transfers=edges.filter(e=>e.fromBlockId===target);
      const ops=node.block.operationIds.map(id=>operations.get(id)!);
      if(transfers.length===0 && ops.at(-1)?.kind?.startsWith("Control.Return") &&
        ops.every(op=>returnTailOperation(op.operationId)) &&
        edges.filter(e=>e.toBlockId===target).every(e=>body.has(e.fromBlockId))) {
        body.add(target);normalExits.delete(target);
      }
    }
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
    if ((crossesTransparentTail || allowNormal) && exit !== undefined && !crossesBody) {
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
    if (boundary !== undefined) exitCompletions.set(boundary, { kind: "normal", continuesTo: exit! });
    const bodyPlan = subplan(body, bodyEntry, exit, boundary);
    const handlerPlan = sharedReturn ? { items: [], loopCount: 0, localDispatcherCount: 0, expandedBlockCount: 0 }
      : subplan(handler, handlerEntry, exit, boundary);
    if (!bodyPlan || !handlerPlan) {
      if (boundary !== undefined) exitCompletions.delete(boundary);
      continue;
    }
    expanded += bodyPlan.expandedBlockCount + handlerPlan.expandedBlockCount;
    if (expanded > budget) return reject("protected-expansion-budget");
    if (boundary !== undefined) syntheticBlocks.add(boundary);
    const id = fresh("block"), block = nodes.get(bodyEntry)!.block;
    if (exit === undefined) {
      const memberLeaves = [...members].filter(m =>
        !edges.some(e => e.fromBlockId === m && e.kind !== "exception" && members.has(e.toBlockId)));
      const leafKinds = memberLeaves.map(m => {
        const explicit = exitCompletions.get(m);
        if (explicit) return explicit.kind;
        const blk = nodes.get(m)?.block;
        const lastOp = blk?.operationIds.length ? operations.get(blk.operationIds.at(-1)!) : undefined;
        if (lastOp?.kind === "Control.Return" || lastOp?.kind === "Control.ReturnUndefined") return "return";
        if (lastOp?.kind === "Control.Throw") return "throw";
        return null;
      });
      if (leafKinds.length > 0 && leafKinds.every(k => k === "return" || k === "throw")) {
        exitCompletions.set(id, { kind: leafKinds.every(k => k === "return") ? "return" : "throw" });
      }
    }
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
    trace.push({ operator: "try-catch", regionId: id, blocks: [...originals],
      operationIds: [...originals].flatMap(id => blocksById.get(id)?.operationIds ?? []), exits: exit ? [exit] : [], exceptionEdgeIds: catchEdgeIds });
    reducedTables.add(table);
    // Only candidates whose protection or entry/handler adjacency changed are
    // reconsidered. Independent failed regions do not trigger another full pass.
    if(allowNormal)for(const candidate of sortedTables) {
      if(reducedTables.has(candidate)||queued.has(candidate))continue;
      const affected=candidate.protectedBlockIds.some(id=>originals.has(id)||id===exit)||
        !!candidate.handlerBlockId&&originals.has(candidate.handlerBlockId);
      if(affected){queued.add(candidate);work.push(candidate);}
    }
    if (members.has(entry)) entry = id;
  }
  // Preserve an unknown compound protocol in its smallest single-entry loop
  // region. Prefixes, suffixes and independent proved regions remain structured.
  if(allowNormal && edges.some(edge=>edge.kind==='exception')) {
    const graph={...fn,entryBlockId:entry,blocks:[...nodes.values()].map(n=>({...n.block,operationIds:[]})),
      operations:[],values:[],parameterValueIds:[],edges:edges.filter(e=>e.kind!=='exception')};
    const facts=analyzeFunction(graph);
    for(const loop of [...facts.naturalLoops].sort((a,b)=>a.blockIds.length-b.blockIds.length)) {
      if(!nodes.has(loop.headerBlockId))continue;
      const links=edges.filter(e=>loop.blockIds.includes(e.fromBlockId)&&!loop.blockIds.includes(e.toBlockId)&&e.kind!=='exception');
      const throwsOnly=(id:string,seen=new Set<string>()):boolean=>{
        if(seen.has(id))return false;const node=nodes.get(id);if(!node)return false;
        const op=operations.get(node.block.operationIds.at(-1)??'');if(op?.kind==='Control.Throw')return true;
        const adjacent=edges.filter(e=>e.fromBlockId===id&&e.kind!=='exception');
        return adjacent.length>0&&adjacent.every(e=>throwsOnly(e.toBlockId,new Set(seen).add(id)));
      };
      const exits=new Set(links.map(e=>e.toBlockId).filter(id=>!throwsOnly(id)));if(exits.size!==1)continue;
      const exit=[...exits][0]!,members=new Set<string>(),pending=[loop.headerBlockId];
      while(pending.length){const id=pending.pop()!;if(id===exit||members.has(id))continue;members.add(id);
        pending.push(...edges.filter(e=>e.fromBlockId===id).map(e=>e.toBlockId));}
      if(!edges.some(e=>members.has(e.fromBlockId)&&e.kind==='exception')||
        [...members].some(id=>!nodes.has(id))||
        edges.some(e=>members.has(e.toBlockId)&&!members.has(e.fromBlockId)&&e.toBlockId!==loop.headerBlockId))continue;
      const id=fresh('block'),originals=new Set([...members].flatMap(m=>[...nodes.get(m)!.originals]));
      retained.set(id,{entry:loop.headerBlockId,exit,blocks:[...originals]});
      for(const blockId of originals) for(const op of blocksById.get(blockId)?.operationIds??[])elidedOperationIds.delete(op);
      for(const [key,value]of iterators) if([...value.candidate.members].every(id=>originals.has(id)))iterators.delete(key);
      const block=nodes.get(loop.headerBlockId)!.block;
      for(const member of members)nodes.delete(member);
      nodes.set(id,{block:{...block,blockId:id,operationIds:[]},entryOriginal:loop.headerBlockId,originals});
      edges=edges.flatMap(e=>members.has(e.fromBlockId)?[]:[members.has(e.toBlockId)?{...e,toBlockId:id}:e]);
      edges.push({edgeId:fresh('edge'),fromBlockId:id,toBlockId:exit,successorIndex:0,kind:'fallthrough',evidence:'sir-explicit'});
      trace.push({operator:'retained',regionId:id,blocks:[...originals],operationIds:[],exits:[exit]});
      if(members.has(entry))entry=id;
    }
  }
  if (allowNormal && edges.some(edge => edge.kind === 'exception')) {
    const graph = { ...fn, entryBlockId: entry, blocks: [...nodes.values()].map(n => ({ ...n.block, operationIds: [] })),
      operations: [], values: [], parameterValueIds: [], edges };
    const cfg = analyzeFunction(graph);
    const domByBlock = new Map(cfg.blocks.map(b => [b.blockId, new Set(b.dominatorBlockIds)]));
    const activeIds = [...nodes.keys()];
    const outAll = new Map<string, string[]>(activeIds.map(id => [id, []]));
    for (const e of edges) outAll.get(e.fromBlockId)?.push(e.toBlockId);
    const EXIT = "__ark_virtual_exit__";
    const postDom = new Map<string, Set<string>>();
    const allSet = new Set([...activeIds, EXIT]);
    for (const id of activeIds) postDom.set(id, (outAll.get(id)?.length ?? 0) === 0 ? new Set([id, EXIT]) : new Set(allSet));
    let pdChanged = true;
    while (pdChanged) {
      pdChanged = false;
      for (const id of activeIds) {
        const succs = outAll.get(id) ?? [];
        if (succs.length === 0) continue;
        const first = postDom.get(succs[0]!)!;
        const next = new Set<string>([id]);
        for (const cand of first) {
          if (cand === id || succs.every(s => postDom.get(s)!.has(cand))) next.add(cand);
        }
        const cur = postDom.get(id)!;
        if (next.size !== cur.size || [...next].some(x => !cur.has(x))) {
          postDom.set(id, next); pdChanged = true;
        }
      }
    }
    const collapseBadRegion = (regionEntry: string, regionExit: string | undefined): boolean => {
      const members = new Set<string>(), q = [regionEntry];
      while (q.length) {
        const cur = q.pop()!;
        if (cur === regionExit || members.has(cur)) continue;
        members.add(cur);
        for (const e of edges) if (e.fromBlockId === cur) q.push(e.toBlockId);
      }
      if (!edges.some(e => members.has(e.fromBlockId) && e.kind === 'exception')) return false;
      if ([...members].some(m => !nodes.has(m))) return false;
      if (edges.some(e => members.has(e.toBlockId) && !members.has(e.fromBlockId) && e.toBlockId !== regionEntry)) return false;
      if (members.size === nodes.size && regionExit === undefined) return false;
      const id = fresh('block');
      const originals = new Set([...members].flatMap(m => [...nodes.get(m)!.originals]));
      const entryNode = nodes.get(regionEntry)!;
      const exitOrig = regionExit ? nodes.get(regionExit)!.entryOriginal : undefined;
      retained.set(id, { entry: entryNode.entryOriginal, exit: exitOrig, blocks: [...originals] });
      for (const blockId of originals) for (const op of blocksById.get(blockId)?.operationIds ?? []) elidedOperationIds.delete(op);
      for (const m of members) {
        regions.delete(m);
        const it = iterators.get(m);
        if (it) iterators.delete(m);
      }
      for (const [key, value] of iterators) if ([...value.candidate.members].every(m => originals.has(m))) iterators.delete(key);
      nodes.set(id, { block: { ...entryNode.block, blockId: id, operationIds: [] }, entryOriginal: entryNode.entryOriginal, originals });
      for (const m of members) nodes.delete(m);
      edges = edges.flatMap(e => members.has(e.fromBlockId) ? [] : [members.has(e.toBlockId) ? { ...e, toBlockId: id } : e]);
      if (regionExit !== undefined) {
        edges.push({ edgeId: fresh('edge'), fromBlockId: id, toBlockId: regionExit, successorIndex: 0, kind: 'fallthrough', evidence: 'sir-explicit' });
      }
      trace.push({ operator: 'retained', regionId: id, blocks: [...originals], operationIds: [], exits: exitOrig ? [exitOrig] : [] });
      if (members.has(entry)) entry = id;
      return true;
    };
    const remExceptionEdges = edges.filter(e => e.kind === 'exception');
    const badNodes = new Set(remExceptionEdges.flatMap(e => [e.fromBlockId, e.toBlockId]));
    const commonDoms = [...domByBlock.get([...badNodes][0]!) ?? []].filter(d =>
      [...badNodes].every(n => domByBlock.get(n)?.has(d))).sort((a, b) =>
      (domByBlock.get(b)?.size ?? 0) - (domByBlock.get(a)?.size ?? 0));
    if (commonDoms.length > 0) {
      const regionEntry = commonDoms[0]!;
      const pds = [...(postDom.get(regionEntry) ?? [])]
        .filter(p => p !== regionEntry && p !== EXIT && !badNodes.has(p) && nodes.has(p))
        .sort((a, b) => (postDom.get(b)?.size ?? 0) - (postDom.get(a)?.size ?? 0));
      let placed = false;
      for (const regionExit of pds) {
        if (collapseBadRegion(regionEntry, regionExit)) { placed = true; break; }
      }
      if (!placed) collapseBadRegion(regionEntry, undefined);
    }
  }
  if ((!allowNormal && !regions.size) || edges.some(edge => edge.kind === "exception")) {
    if(allowNormal)for(const edge of edges.filter(e=>e.kind==='exception').slice(0,6))
      onReject?.(`region-unmerged-exception:${edge.fromBlockId}->${edge.toBlockId}`);
    return reject("protected-unmerged-handler");
  }
  let flow = planNormalRegions({ ...fn, entryBlockId: entry, blocks: [...nodes.values()].map(node => node.block), edges },
    new Map(), new Set(), "protectedRoot_region", undefined, { exitCompletions });
  if (!flow) return reject("protected-unstructured-outer-graph");
  if(allowNormal) flow=reduceSharedFinally(fn,flow,regions,syntheticBlocks,elidedOperationIds,trace);
  let renderedBlocks = 0;
  const withinBudget = (items: NormalRegionPlan["items"]): boolean => items.every(item => {
    if (item.kind === "block") {
      if (++renderedBlocks > budget) return false;
      const iterator = iterators.get(item.blockId);
      if (iterator) return withinBudget(iterator.body.items);
      const region = regions.get(item.blockId);
      return !region || withinBudget(region.body.items) && withinBudget(region.handler.items);
    }
    if (item.kind === "finally") return withinBudget(item.body) && withinBudget(item.cleanup);
    if (item.kind === "if") return withinBudget(item.yes) && withinBudget(item.no);
    if (item.kind === "loop") return withinBudget(item.body);
    if (item.kind === "dispatch") return item.cases.every(branch => withinBudget(branch.body));
    return true;
  });
  const live = new Set<string>();
  for (const op of fn.operations) if (!elidedOperationIds.has(op.operationId) && !["Core.Move","Core.Phi","Core.CatchPhi"].includes(op.kind))
    op.operandValueIds.forEach(id => live.add(id));
  for (const iterator of iterators.values()) { live.add(iterator.candidate.iterableValueId); live.add(iterator.candidate.iterationValueId); }
  const definitions = new Map(fn.operations.flatMap(op => op.resultValueIds.map(id => [id, op] as const)));
  let changed = true;
  while (changed) { changed = false;
    for (const id of [...live]) { const op = definitions.get(id);
      if (op && (!elidedOperationIds.has(op.operationId) || ["Core.Move","Core.Phi"].includes(op.kind))) for (const input of op.operandValueIds)
        if (!live.has(input)) { live.add(input); changed = true; }
    }
  }
  const suppressedValueIds = new Set(fn.values.filter(v => { const op = definitions.get(v.valueId);
    return !live.has(v.valueId) && op && (elidedOperationIds.has(op.operationId) || ["Core.Move","Core.Phi","Core.CatchPhi"].includes(op.kind));
  }).map(v => v.valueId));
  const normalTrace=(items:readonly import('./normal-regions.js').NormalRegionItem[],scope:string):string[]=>{
    const blocks:string[]=[],copies:string[]=[];
    for(const item of items){
      if(item.kind==='block'){blocks.push(...(nodes.get(item.blockId)?.originals??[item.blockId]));}
      else if(item.kind==='copies')copies.push(item.edgeId);
      else if(item.kind==='if'){
        const members=[item.blockId,...normalTrace(item.yes,item.blockId+':yes'),...normalTrace(item.no,item.blockId+':no')];
        blocks.push(...members);trace.push({operator:'if',regionId:item.blockId,blocks:[...new Set(members)],
          operationIds:(blocksById.get(item.blockId)?.operationIds??[]).filter(id=>operations.get(id)?.kind==='Control.If'),exits:[]});
      }else if(item.kind==='loop'){
        const members=normalTrace(item.body,item.regionId);blocks.push(...members);
        trace.push({operator:'loop',regionId:item.regionId,blocks:[...new Set(members)],operationIds:[],exits:[]});
      }else if(item.kind==='finally')blocks.push(...normalTrace(item.body,item.regionId+':try'),...normalTrace(item.cleanup,item.regionId+':finally'));
      else if(item.kind==='dispatch'){
        const members=item.cases.flatMap(c=>normalTrace(c.body,item.regionId+':'+c.blockId));blocks.push(...members);
        trace.push({operator:'local-dispatch',regionId:item.regionId,blocks:[...new Set(members)],operationIds:[],exits:[]});
      }
    }
    if(copies.length)trace.push({operator:'sequence',regionId:scope,blocks:[...new Set(blocks)],operationIds:[],exits:[],copyEdgeIds:copies});
    return blocks;
  };
  if(allowNormal){
    for(const[id,r]of regions){normalTrace(r.body.items,id+':try');normalTrace(r.handler.items,id+':catch');}
    for(const[id,r]of iterators)normalTrace(r.body.items,id+':body');
    normalTrace(flow.items,'root');
  }
  trace.push({ operator: "normal", regionId: "root", blocks: [...nodes.values()].flatMap(n => [...n.originals]),
    operationIds: [], exits: [] });
  return withinBudget(flow.items) ? { flow, regions, syntheticBlocks, exitCompletions, iterators, iteratorExitTests, retained, trace, elidedOperationIds, suppressedValueIds }
    : reject("protected-expansion-budget");
}
