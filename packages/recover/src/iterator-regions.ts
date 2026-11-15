import type { SirFunction, SirOperation } from '@arkreverse/sir';
import { verifyIteratorClose } from './iterator-protocol.js';
import { payloadString, roleValue, resultDefinitions } from './operation-utils.js';

/** A reviewed synchronous iterator protocol. Original operations and copy edges
 * stay attached even when the language loop takes over next/done/close. */
export type { IteratorRegionCandidate } from "@arkreverse/sir";
import type { IteratorRegionCandidate } from "@arkreverse/sir";

/** Match data identities and the complete exception-close graph, never PC offsets,
 * register numbers, application names or the source method's name. */
export function analyzeIteratorRegions(fn: SirFunction): IteratorRegionCandidate[] {
  const definitions = resultDefinitions(fn), ops = new Map(fn.operations.map(o => [o.operationId, o]));
  const blocks = new Map(fn.blocks.map(b => [b.blockId, b]));
  const outgoing = (id: string) => fn.edges.filter(e => e.fromBlockId === id);
  const ordinary = (id: string) => outgoing(id).filter(e => e.kind !== 'exception');
  const operations = (id: string) => (blocks.get(id)?.operationIds ?? []).map(id => ops.get(id)!);
  const roots = (id: string, seen = new Set<string>()): Set<string> => {
    if (seen.has(id)) return new Set(); const next = new Set(seen).add(id), op = definitions.get(id);
    if (op && ['Core.Move','Core.Phi'].includes(op.kind)) return new Set(op.operandValueIds.flatMap(v => [...roots(v, next)]));
    return new Set([id]);
  };
  const is = (id: string, expected: string) => { const r = roots(id); return r.size === 1 && r.has(expected); };
  const property = (op: SirOperation, name: string) => op.kind === 'Dyn.Ldobjbyname' && payloadString(op) === name;
  const neutral = (op: SirOperation) => ['Core.Move','Core.Phi','Core.CatchPhi','Core.Nop','Control.Jump'].includes(op.kind);
  const reachable = new Set<string>(), pending = fn.entryBlockId ? [fn.entryBlockId] : [];
  while (pending.length) { const id = pending.pop()!; if (reachable.has(id)) continue;
    reachable.add(id); pending.push(...outgoing(id).map(e=>e.toBlockId)); }
  const results: IteratorRegionCandidate[] = [];
  for (const get of fn.operations.filter(o => o.kind === 'Dyn.GetIterator')) {
    const iterator = get.resultValueIds[0]!;
    const nexts = fn.operations.filter(o => property(o,'next') && is(roleValue(o,'receiver'), iterator));
    if (nexts.length !== 1) continue;
    const next = nexts[0]!, calls = fn.operations.filter(o => o.kind === 'Dyn.Callthis0' &&
      is(roleValue(o,'receiver'), iterator) && is(roleValue(o,'callee'), next.resultValueIds[0]!));
    if (calls.length !== 1) continue;
    const call = calls[0]!, result = call.resultValueIds[0]!;
    const done = fn.operations.find(o => property(o,'done') && is(roleValue(o,'receiver'), result));
    const value = fn.operations.find(o => property(o,'value') && is(roleValue(o,'receiver'), result));
    const guard = fn.operations.find(o => o.kind === 'Guard.Object' && is(roleValue(o,'value'),result));
    if (!done || !value || !guard) continue;
    let header = call.blockId; // Split headers are handled only when all pieces have a private chain below.
    const backwardSeen=new Set<string>();
    while(!backwardSeen.has(header)) {
      backwardSeen.add(header);
      const incoming=fn.edges.filter(e=>e.toBlockId===header&&e.kind!=='exception'&&reachable.has(e.fromBlockId));
      if(incoming.length!==1)break;const previous=incoming[0]!.fromBlockId;
      if(!operations(previous).every(neutral)||ordinary(previous).length!==1)break;
      header=previous;
    }
    const stepBlocks = new Set<string>(); let current = header, branch: SirOperation | undefined;
    while (!stepBlocks.has(current)) {
      stepBlocks.add(current);
      branch = operations(current).find(o => o.kind === 'Control.If');
      if (branch) break;
      const edges = ordinary(current); if (edges.length !== 1) break;
      current = edges[0]!.toBlockId;
    }
    if (!branch) continue;
    const step=[...stepBlocks].flatMap(operations).filter(o=>!neutral(o));
    if(step.length!==5||step[0]!==call||step[1]!==guard||step[2]!==done||step[4]!==branch)continue;
    // Delay acquisition only over compiler-local primitive setup, never over
    // application effects or a different protection boundary.
    const prefixSeen=new Set<string>();let prefix=get.blockId, validPrefix=true;
    while(prefix!==header&&!prefixSeen.has(prefix)){
      prefixSeen.add(prefix);const list=operations(prefix),start=prefix===get.blockId?list.indexOf(get):0;
      if(list.slice(start).some(o=>o!==get&&o!==next&&!neutral(o)&&!['Literal.Boolean','Literal.Integer','Literal.Undefined','Literal.Hole'].includes(o.kind))){validPrefix=false;break;}
      const links=ordinary(prefix);if(links.length!==1){validPrefix=false;break;}prefix=links[0]!.toBlockId;
    }
    if(!validPrefix||prefix!==header)continue;
    const handlers=(op:SirOperation)=>outgoing(op.blockId).filter(e=>e.kind==='exception').map(e=>e.toBlockId).sort().join('\0');
    if([next,call,guard,done,value].some(op=>handlers(op)!==handlers(get)))continue;
    const condition = definitions.get(roleValue(branch,'condition'));
    if (!condition || condition.kind !== 'Dyn.IsTrue' || !is(roleValue(condition,'input'),done.resultValueIds[0]!)) continue;
    const entry = ordinary(branch.blockId).find(e => e.kind === 'false'), exitEdge = ordinary(branch.blockId).find(e => e.kind === 'true');
    if (!entry || !exitEdge) continue;
    // Value extraction must be outside the body's close-protected range. If next,
    // done or value throws, native for-of must propagate without IteratorClose.
    const valueBlocks = new Set<string>(); current = entry.toBlockId;
    while (!valueBlocks.has(current)) {
      valueBlocks.add(current); if (current === value.blockId) break;
      if (!operations(current).every(neutral) || ordinary(current).length !== 1) break;
      current = ordinary(current)[0]!.toBlockId;
    }
    if (current !== value.blockId || ordinary(current).length !== 1) continue;
    let bodyEntry = ordinary(current)[0]!.toBlockId;
    const entrySeen=new Set<string>();
    while(!entrySeen.has(bodyEntry)&&!fn.exceptionRegions?.some(t=>t.entryBlockId===bodyEntry)&&
      operations(bodyEntry).every(neutral)&&ordinary(bodyEntry).length===1){
      entrySeen.add(bodyEntry);valueBlocks.add(bodyEntry);bodyEntry=ordinary(bodyEntry)[0]!.toBlockId;
    }
    const table = fn.exceptionRegions?.find(t => t.entryBlockId === bodyEntry && t.catchAll &&
      !stepBlocks.has(t.handlerBlockId ?? '') && !t.protectedBlockIds.includes(value.blockId));
    if (!table?.handlerBlockId) continue;
    const foreignHandlers=new Set((fn.exceptionRegions??[]).filter(t=>t.handlerBlockId!==table.handlerBlockId &&
      (t.protectedBlockIds.includes(get.blockId)||[...stepBlocks].some(id=>t.protectedBlockIds.includes(id)))).map(t=>t.handlerBlockId!));
    const selectedEdges = new Map<string,string>(), normalClose = new Set<string>();
    const originalBody = new Set(table.protectedBlockIds.filter(id=>blocks.has(id)));
    // Normal abrupt completions contain an inlined IteratorClose. Verify its
    // complete success/error graph, then let native return/break perform it.
    for (const blockId of originalBody) {
      const branch = operations(blockId).find(o=>o.kind==='Control.If');
      const test = branch && definitions.get(roleValue(branch,'condition'));
      if (!test || test.kind !== 'Dyn.IsTrue') continue;
      const skip=ordinary(blockId).find(e=>e.kind==='true'), work=ordinary(blockId).find(e=>e.kind==='false');
      if(!skip||!work)continue;
      let continuation=skip.toBlockId; const seenContinuation=new Set<string>();
      while(!seenContinuation.has(continuation)&&operations(continuation).every(neutral)&&ordinary(continuation).length===1){
        seenContinuation.add(continuation);continuation=ordinary(continuation)[0]!.toBlockId;
      }
      const subgraph=new Set<string>(), pending=[work.toBlockId];
      while(pending.length){const id=pending.pop()!;if(id===continuation||subgraph.has(id)||id===header||foreignHandlers.has(id))continue;
        subgraph.add(id);pending.push(...outgoing(id).map(e=>e.toBlockId));}
      const returns=[...subgraph].flatMap(operations).filter(o=>property(o,'return')&&is(roleValue(o,'receiver'),iterator));
      if(!returns.length||!verifyIteratorClose(fn,blockId,new Set([blockId,...subgraph]),iterator,null,continuation))continue;
      selectedEdges.set(blockId,skip.edgeId);
      // Keep the branch as an empty jump so its skip edge retains the exact
      // ordinary copies selecting the pending return/break continuation.
      for(const id of subgraph)if(originalBody.has(id))normalClose.add(id);
    }
    const body = new Set<string>(), handler = new Set<string>();
    const bodyQueue=[bodyEntry];
    while(bodyQueue.length){const id=bodyQueue.pop()!;if(body.has(id)||!originalBody.has(id))continue;
      body.add(id);bodyQueue.push(...ordinary(id).filter(e=>!selectedEdges.has(id)||selectedEdges.get(id)===e.edgeId).map(e=>e.toBlockId));}

    // Private neutral back-edge trampolines are part of the body, not a second exit.
    for (let changed = true; changed;) {
      changed = false;
      for (const id of [...body]) for (const edge of ordinary(id).filter(e=>!selectedEdges.has(id)||selectedEdges.get(id)===e.edgeId)) {
        const target = edge.toBlockId;
        if (body.has(target) || stepBlocks.has(target) || target === exitEdge.toBlockId || target === table.handlerBlockId) continue;
        if (operations(target).every(o=>neutral(o)||["Control.Return","Control.ReturnUndefined"].includes(o.kind)) && ordinary(target).length <= 1 &&
          fn.edges.filter(e => e.toBlockId === target).every(e => body.has(e.fromBlockId))) { body.add(target); changed = true; }
      }
    }
    const queue = [table.handlerBlockId];
    while (queue.length) {
      const id = queue.pop()!; if (handler.has(id) || body.has(id) || foreignHandlers.has(id) || stepBlocks.has(id) || id === exitEdge.toBlockId) continue;
      handler.add(id); queue.push(...outgoing(id).map(e => e.toBlockId));
    }
    const catchOps = [...handler].flatMap(operations);
    const returnLoads = catchOps.filter(o => property(o,'return') && is(roleValue(o,'receiver'), iterator));
    if (returnLoads.length !== 1) continue;
    const close = returnLoads[0]!, closeCalls = catchOps.filter(o => o.kind === 'Dyn.Callthis0' &&
      is(roleValue(o,'callee'),close.resultValueIds[0]!) && is(roleValue(o,'receiver'),iterator));
    if (closeCalls.length !== 1 || catchOps.some(o => !neutral(o) && !['Control.If','Control.Throw','Dyn.IsTrue',
      'Literal.Undefined','Literal.Boolean','Literal.Hole','Dyn.Equal','Dyn.Callthis0','Dyn.Ldobjbyname'].includes(o.kind)) ||
      catchOps.some(o => o.kind === 'Dyn.Ldobjbyname' && o !== close) ||
      catchOps.some(o => o.kind === 'Dyn.Callthis0' && o !== closeCalls[0])) continue;
    // The close protocol must always rethrow the original body exception, including
    // when looking up/calling return throws. CatchPhi of the close is not that value.
    const caught = operations(table.handlerBlockId).filter(o => o.kind === 'Core.CatchPhi');
    const bodyThrows = fn.edges.filter(e=>body.has(e.fromBlockId)&&e.kind==='exception'&&e.toBlockId===table.handlerBlockId);
    if (caught.length !== 1 || bodyThrows.some(edge=>!verifyIteratorClose(fn, table.handlerBlockId!, handler, iterator,
      caught[0]!.resultValueIds[0]!, null, edge.edgeId))) continue;
    const members = new Set([...stepBlocks,...valueBlocks,...body,...handler,...normalClose]);
    if (fn.edges.some(e => reachable.has(e.fromBlockId) && members.has(e.toBlockId) && !members.has(e.fromBlockId) && e.toBlockId !== header)) continue;
    const activeEdges = fn.edges.filter(e=>!selectedEdges.has(e.fromBlockId)||e.kind==='exception'||selectedEdges.get(e.fromBlockId)===e.edgeId);
    const repeat = activeEdges.filter(e => body.has(e.fromBlockId) && e.toBlockId === header && e.kind !== 'exception');
    // A reviewed inline close may continue/break an enclosing loop instead of
    // reaching this iterator's done exit. Track only its private neutral relay;
    // arbitrary exits without a verified close are never made native transfers.
    const closedTransfers = new Set<string>();
    for (const selected of selectedEdges.values()) {
      let edge=activeEdges.find(e=>e.edgeId===selected),seen=new Set<string>();
      while(edge&&!seen.has(edge.edgeId)) {
        seen.add(edge.edgeId);closedTransfers.add(edge.edgeId);
        const target=edge.toBlockId;
        if(!body.has(target)||!operations(target).every(neutral)||ordinary(target).length!==1)break;
        edge=ordinary(target)[0];
      }
    }
    const transfers=activeEdges.filter(e=>body.has(e.fromBlockId)&&!body.has(e.toBlockId)&&
      !stepBlocks.has(e.toBlockId)&&e.toBlockId!==exitEdge.toBlockId&&e.kind!=='exception');
    if (!repeat.length || transfers.some(e=>!closedTransfers.has(e.edgeId))) continue;
    const bodyExceptions = fn.edges.filter(e => body.has(e.fromBlockId) && e.kind === 'exception');
    if (bodyExceptions.some(e => e.toBlockId !== table.handlerBlockId)) continue;
    const allowedStep = new Set([get.operationId,next.operationId,call.operationId,guard.operationId,done.operationId,
      condition.operationId,branch.operationId,value.operationId]);
    if ([...stepBlocks,...valueBlocks].flatMap(operations).some(o => !neutral(o) && !allowedStep.has(o.operationId))) continue;
    // Protocol values must not escape into user code; iteration value alone is the
    // public output. Back-edge phis may alias iterator/next but never expose them.
    const protocolSeeds = new Set([iterator,next.resultValueIds[0]!,result,done.resultValueIds[0]!,guard.resultValueIds[0]!]);
    if ([...body].flatMap(operations).some(o => !neutral(o) && o.operandValueIds.some(v =>
      [...roots(v)].some(r => protocolSeeds.has(r))))) continue;
    const elided = new Set([get.operationId,next.operationId,...[...stepBlocks,...valueBlocks,...handler,...normalClose].flatMap(operations).map(o => o.operationId)]);
    for(const blockId of selectedEdges.keys()) for(const op of operations(blockId))
      if(op.kind==='Control.If'||op.kind==='Dyn.IsTrue')elided.add(op.operationId);
    const exceptionIds = new Set(fn.edges.filter(e => members.has(e.fromBlockId) && e.kind === 'exception' && handler.has(e.toBlockId)).map(e => e.edgeId));
    results.push({ header,bodyEntry,valueBlock:value.blockId,exit:exitEdge.toBlockId,
      iterableValueId:roleValue(get,'iterable'),iterationValueId:value.resultValueIds[0]!,members,bodyBlocks:body,
      entryEdgeId:ordinary(value.blockId)[0]!.edgeId,doneEdgeId:exitEdge.edgeId,
      repeatEdgeIds:new Set(repeat.map(e=>e.edgeId)),breakEdgeIds:new Set(activeEdges.filter(e=>body.has(e.fromBlockId)&&e.toBlockId===exitEdge.toBlockId&&e.kind!=='exception').map(e=>e.edgeId)),exceptionEdgeIds:exceptionIds,elidedOperationIds:elided,
      protocolOperationIds:[...elided], selectedEdges,
      ...(transfers.length?{transferEdgeTargets:new Map(transfers.map(e=>[e.edgeId,e.toBlockId]))}:{}) });
  }
  return results;
}
