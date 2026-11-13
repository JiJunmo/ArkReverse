import type { SirFunction } from './model.js';
import type { NormalRegionItem, NormalRegionPlan } from './normal-regions.js';
import type { ProtectedRegion, RegionReductionStep } from './region-workgraph.js';

/** Fold a shared pending-completion epilogue after catch regions have been
 * reduced. Scope, effects and original operations are still available here.
 * Return paths that already contain cleanup keep that code and explicitly bypass
 * the shared epilogue. No equality or exception-boundary guess removes a copy. */
export function reduceSharedFinally(fn: SirFunction, root: NormalRegionPlan, regions: Map<string,ProtectedRegion>,
  boundaries: ReadonlySet<string>, elided: Set<string>, trace: RegionReductionStep[]): NormalRegionPlan {
  const definitions=new Map(fn.operations.flatMap(op=>op.resultValueIds.map(id=>[id,op] as const)));
  const ops=new Map(fn.operations.map(op=>[op.operationId,op])), blocks=new Map(fn.blocks.map(b=>[b.blockId,b]));
  const operations=(id:string)=>(blocks.get(id)?.operationIds??[]).map(id=>ops.get(id)!);
  const seeds=(id:string,seen=new Set<string>()):Set<string>=>{
    if(seen.has(id))return new Set();const op=definitions.get(id),next=new Set(seen).add(id);
    return op&&['Core.Move','Core.Phi'].includes(op.kind)?new Set(op.operandValueIds.flatMap(v=>[...seeds(v,next)])):new Set([id]);
  };
  const plainOps=(items:readonly NormalRegionItem[],seen=new Set<string>()):typeof fn.operations[number][]=>items.flatMap(item=>{
    if(item.kind==='block'){
      const region=regions.get(item.blockId);
      if(region&&!seen.has(item.blockId))return plainOps([...region.body.items,...region.handler.items],new Set(seen).add(item.blockId));
      return operations(item.blockId);
    }
    if(item.kind==='if')return plainOps([...item.yes,...item.no],seen);
    if(item.kind==='loop')return plainOps(item.body,seen);
    if(item.kind==='dispatch')return plainOps(item.cases.flatMap(c=>c.body),seen);
    if(item.kind==='finally')return plainOps([...item.body,...item.cleanup],seen);
    return [];
  });
  const understood=(items:readonly NormalRegionItem[],seen=new Set<string>()):boolean=>items.every(item=>{
    if(item.kind==='block') {const region=regions.get(item.blockId);if(region&&!seen.has(item.blockId))
      return understood([...region.body.items,...region.handler.items],new Set(seen).add(item.blockId));
      return blocks.has(item.blockId)||boundaries.has(item.blockId);}
    if(item.kind==='if')return understood([...item.yes,...item.no],seen);
    if(item.kind==='loop')return understood(item.body,seen);
    if(item.kind==='dispatch'||item.kind==='state')return false;
    if(item.kind==='finally')return understood([...item.body,...item.cleanup],seen);
    return true;
  });
  const rewrite=(items:readonly NormalRegionItem[]):NormalRegionItem[]=>{
    let result=items.map((item):NormalRegionItem=>item.kind==='if'?{...item,yes:rewrite(item.yes),no:rewrite(item.no)}:
      item.kind==='loop'?{...item,body:rewrite(item.body)}:item);
    for(let index=0;index<result.length;index++){
      const item=result[index];if(item?.kind!=='block')continue;
      const region=regions.get(item.blockId);if(!region)continue;
      if(!understood([...region.body.items,...region.handler.items]))continue;
      const preserveReturnBypass=plainOps(region.body.items).some(op=>op.kind.startsWith('Control.Return'));
      if(plainOps(region.handler.items).some(op=>!['Core.Phi','Core.CatchPhi','Core.Move','Core.Nop','Control.Jump'].includes(op.kind)))continue;
      for(let end=index+1;end<result.length;end++){
        const guard=result[end]!;if(guard.kind!=='if')continue;
        const control=operations(guard.blockId).find(op=>op.kind==='Control.If');
        const comparison=control&&definitions.get(control.operandValueIds[0]!);
        if(!comparison||comparison.kind!=='Dyn.NotEqual')continue;
        const [left,right]=comparison.operandValueIds;
        const isHole=(id:string)=>[...seeds(id)].every(v=>definitions.get(v)?.kind==='Literal.Hole');
        const pending=left&&isHole(left)?right:right&&isHole(right)?left:undefined;
        if(!pending)break;
        const roots=seeds(pending),caught=region.catchValueId;
        if(!roots.has(caught)||[...roots].some(v=>v!==caught&&definitions.get(v)?.kind!=='Literal.Hole'))break;
        const thrown=plainOps(guard.yes).filter(op=>op.kind==='Control.Throw');
        if(thrown.length!==1||[...seeds(thrown[0]!.operandValueIds[0]!)].some(v=>!roots.has(v))||
          plainOps(guard.yes).some(op=>!['Core.Phi','Core.Move','Literal.Hole','Control.Throw'].includes(op.kind)))break;
        const cleanup=result.slice(index+1,end);
        if(!understood(cleanup))break;
        if(plainOps(cleanup).some(op=>['Control.Return','Control.ReturnUndefined','Control.Throw'].includes(op.kind)))break;
        const ids=[comparison.operationId,control!.operationId,thrown[0]!.operationId,
          ...[...roots].filter(v=>v!==caught).map(v=>definitions.get(v)!.operationId)];
        ids.forEach(id=>elided.add(id));
        // The eliminated rethrow path can still select SSA snapshots consumed
        // by an enclosing catch. Keep its register-only copies after cleanup;
        // the language finally then propagates the exception with those values.
        // These writes target private SSA locals and are harmless on normal exit.
        result.splice(index,end-index+1,{kind:'finally',regionId:item.blockId,body:[item],cleanup:[...cleanup,...guard.yes],operationIds:ids,
          ...(preserveReturnBypass?{preserveReturnBypass:true}:{})},...guard.no);
        trace.push({operator:'try-finally',regionId:item.blockId,blocks:plainOps([...region.body.items,...cleanup]).map(op=>op.blockId),operationIds:ids,exits:[]});
        break;
      }
    }
    return result;
  };
  // Inner protected regions first; outer passes can then consume their result.
  for(const [id,region]of regions)regions.set(id,{...region,body:{...region.body,items:rewrite(region.body.items)},handler:{...region.handler,items:rewrite(region.handler.items)}});
  return{...root,items:rewrite(root.items)};
}
