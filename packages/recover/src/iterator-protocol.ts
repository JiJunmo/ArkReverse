import type { SirFunction, SirOperation } from '@arkreverse/sir';
import { payloadString, roleValue, resultDefinitions } from './operation-utils.js';

/** Finite abstract execution of compiler cleanup, not execution of application
 * code. Unknown branches/operations reject. All possible return-method states,
 * result types and abrupt completions in this protocol are enumerated. */
export function verifyIteratorClose(fn: SirFunction, start: string, members: ReadonlySet<string>,
  iteratorId: string, originalCatchValue: string | null, stop: string | null, entryEdgeId?: string): boolean {
  const definitions = resultDefinitions(fn), operations = new Map(fn.operations.map(o=>[o.operationId,o]));
  const blocks = new Map(fn.blocks.map(b=>[b.blockId,b]));
  const unknown = Symbol('unknown'), iterator = Symbol('iterator'), method = Symbol('return-method');
  const object = Symbol('object'), original = Symbol('original-error'), failure = Symbol('close-error'), hole = Symbol('hole');
  const cases = ['undefined','null','object','primitive','not-callable','get-error','call-error'] as const;
  for (const scenario of cases) {
    const values = new Map<string, unknown>([[iteratorId,iterator]]);
    if (originalCatchValue) values.set(originalCatchValue,original);
    const evaluate = (id: string, visiting = new Set<string>()): unknown => {
      if (values.has(id)) return values.get(id);
      if (visiting.has(id)) return unknown;
      const op = definitions.get(id), next = new Set(visiting).add(id);
      if (!op) return unknown;
      if (op.kind === 'Core.Move') return evaluate(op.operandValueIds[0]!,next);
      if (op.kind === 'Core.Phi') {
        const inputs = op.operandValueIds.map(v=>evaluate(v,next)).filter(v=>v!==unknown);
        return inputs.length && inputs.every(v=>v===inputs[0]) ? inputs[0] : unknown;
      }
      if (op.kind === 'Literal.Boolean') return op.opcode?.name === 'LDTRUE';
      if (op.kind === 'Literal.Undefined') return undefined;
      if (op.kind === 'Literal.Null') return null;
      if (op.kind === 'Literal.Hole') return hole;
      return unknown;
    };
    const truth = (id: string, seen = new Set<string>()): Set<boolean | symbol> => {
      const value=evaluate(id);if(value!==unknown)return new Set([!!value]);
      if(seen.has(id))return new Set();const op=definitions.get(id), next=new Set(seen).add(id);
      if(op&&['Core.Move','Core.Phi'].includes(op.kind))return new Set(op.operandValueIds.flatMap(v=>[...truth(v,next)]));
      return new Set([unknown]);
    };
    let id = start, incoming: string | undefined = entryEdgeId, thrown: unknown = originalCatchValue ? original : unknown;
    let gets=0, calls=0, completion: unknown = unknown, steps=0;
    while (++steps < members.size * 4 + 12) {
      if (id === stop) { completion='normal'; break; }
      if (!members.has(id)) return false;
      let abrupt=false;
      const block=blocks.get(id); if (!block) return false;
      // Phi assignment is simultaneous; evaluate all old incoming values first.
      const phis = block.operationIds.map(id=>operations.get(id)!).filter(o=>o.kind==='Core.Phi');
      const copies=phis.map(op=>{
        const input=op.phiOperands.find(p=>p.edgeId===incoming);
        return [op.resultValueIds[0]!,input?.valueId ? evaluate(input.valueId):evaluate(op.resultValueIds[0]!)] as const;
      });
      copies.forEach(([key,v])=>values.set(key,v));
      for (const opId of block.operationIds) {
        const op=operations.get(opId)!, args=op.operandValueIds.map(v=>evaluate(v));
        let value: unknown=unknown;
        if(op.kind==='Core.Phi') continue;
        if(op.kind==='Core.CatchPhi') value=thrown;
        else if(op.kind==='Core.Move') value=args[0];
        else if(op.kind==='Literal.Boolean') value=op.opcode?.name==='LDTRUE';
        else if(op.kind==='Literal.Undefined') value=undefined;
        else if(op.kind==='Literal.Hole') value=hole;
        else if(op.kind==='Core.Nop'||op.kind==='Control.Jump'||op.kind==='Control.If') continue;
        else if(op.kind==='Dyn.IsTrue') { const possible=truth(op.operandValueIds[0]!);if(possible.size!==1||possible.has(unknown))return false; value=[...possible][0]; }
        else if(op.kind==='Dyn.IsFalse') { const possible=truth(op.operandValueIds[0]!);if(possible.size!==1||possible.has(unknown))return false; value=![...possible][0]; }
        else if(['Dyn.Equal','Dyn.NotEqual','Dyn.StrictEqual','Dyn.StrictNotEqual'].includes(op.kind)) {
          if(args.includes(unknown))return false;
          const equal=op.kind.includes('Strict') ? args[0]===args[1] : args[0]===args[1] || args[0]==null && args[1]==null;
          value=op.kind.includes('Not')?!equal:equal;
        } else if(op.kind==='Dyn.Ldobjbyname'&&payloadString(op)==='return'&&args[0]===iterator){
          gets++; if(scenario==='get-error'){thrown=failure;abrupt=true;}
          else value=scenario==='undefined'?undefined:scenario==='null'?null:scenario==='not-callable'?7:method;
        } else if(op.kind==='Dyn.Callthis0'&&args[1]===iterator&&(args[0]===method||args[0]===7)){
          calls++;if(scenario==='call-error'||scenario==='not-callable'){thrown=failure;abrupt=true;}
          else value=scenario==='primitive'?7:object;
        } else if(op.kind==='Guard.Object'){
          if(args[0]!==object){thrown=failure;abrupt=true;}else value=args[0];
        } else if(op.kind==='Control.Throw'){thrown=args[0];abrupt=true;}
        else return false;
        if(abrupt)break;
        op.resultValueIds.forEach(id=>values.set(id,value));
      }
      const links=fn.edges.filter(e=>e.fromBlockId===id);
      if(abrupt){
        const edge=links.find(e=>e.kind==='exception');
        if(!edge||!members.has(edge.toBlockId)){completion=thrown;break;} incoming=edge.edgeId;id=edge.toBlockId;
      } else {
        const control=block.operationIds.map(id=>operations.get(id)!).find(o=>o.kind==='Control.If');
        const test=control?evaluate(roleValue(control,'condition')):undefined;
        if(control&&test===unknown)return false;
        const edges=links.filter(e=>e.kind!=='exception');
        const edge=control?edges.find(e=>e.kind===(test?'true':'false')):edges.length===1?edges[0]:undefined;
        if(!edge)return false;incoming=edge.edgeId;id=edge.toBlockId;
      }
    }
    const shouldCall=!['undefined','null','get-error'].includes(scenario);
    if(gets!==1||calls!==(shouldCall?1:0))return false;
    const expected=originalCatchValue?original:['get-error','call-error','not-callable','primitive'].includes(scenario)?failure:'normal';
    if(completion!==expected)return false;
  }
  return true;
}
