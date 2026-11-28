import assert from 'node:assert/strict';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {simplifyReadableAst} from '../src/readable-transforms.js';
import {simplifyReadableBlock} from '../src/readable-transforms.js';
import {copyExpression} from '../src/readable-ast.js';
import {readableNodeEvidence, readableNodeSemanticFacts, retainRewriteOrigins, type ReadableBindingIdentity, type ReadableNodeOrigins} from '../src/readable-origins.js';
import {isInitializationProvenAt, sameExceptionDomain} from '../src/readable-analysis.js';
import * as ts from 'typescript';
const evaluate=(body:string,values:Record<string,unknown>={},params=['arg0'])=>runInNewContext(`(function(${params.join(',')}) ${body})`,values,{timeout:500});

test('switch matching keeps case reads, writes, exceptions and default/fallthrough order live',()=>{
 const cases=[
  `{let tmp0;tmp0=arg1;switch(arg0){case tmp0:return 1;default:return 0;}}`,
  `{let tmp0;tmp0=arg1;switch(arg0){default:return 0;case arg2(tmp0):return 1;}}`,
  `{let tmp0;tmp0=arg1;switch(arg0){case arg2(tmp0):arg2('body');case arg2(3):return tmp0;default:return 0;}}`,
  `{let tmp0;tmp0=arg1;switch(arg0){case (tmp0=arg2(tmp0)):return tmp0;default:return tmp0;}}`,
  `{let tmp0;try{tmp0=arg1;switch(arg0){case arg2(2):return 1;default:return 0;}}catch(error){return tmp0;}}`,
 ];
 const params=['arg0','arg1','arg2'];
 for(const body of cases){
  const output=simplifyReadableAst(body,params);
  for(const input of [2,3,4])for(const throws of [false,true]){
   const run=(text:string)=>{
    const trace:unknown[]=[];
    try{return {value:evaluate(text,{},params)(input,2,(value:unknown)=>{
     trace.push(value);if(throws)throw Error('case');return value;
    }),trace};}catch(error){return {error:(error as Error).message,trace};}
   };
   assert.deepEqual(run(output),run(body),output);
  }
 }
 const dead=`{let tmp0;tmp0=arg1;switch(arg0){case 1:return 10;default:return 20;}}`;
 const output=simplifyReadableAst(dead,params);
 assert.doesNotMatch(output,/tmp0\s*=/,'unrelated dead stores still disappear');
});

test('forwarded initializers preserve declarations for later writes and constant assignment errors',()=>{
 for(const kind of ['let','const']){
  const body=`{'use strict';${kind} tmp0=arg0();const original=tmp0;tmp0=arg1();return original;}`;
  const output=simplifyReadableAst(body,['arg0','arg1']);
  const run=(text:string)=>{
   const calls:string[]=[];
   try{return {value:evaluate(text,{},['arg0','arg1'])(()=>{calls.push('first');return 7;},
    ()=>{calls.push('second');return 9;}),calls};}
   catch(error){return {error:(error as Error).name,calls};}
  };
  assert.deepEqual(run(output),run(body),output);
 }
});

test('finally stores remain live on a pending throw into an enclosing catch',()=>{
 const cases=[
  `{let tmp0;try{try{throw arg0;}finally{tmp0=arg1;}}catch(error){return tmp0;}}`,
  `{let tmp0;try{try{throw arg0;}finally{if(arg0)tmp0=arg1;else tmp0=7;}}catch(error){return tmp0;}}`,
  `{let tmp0;try{try{return arg0();}finally{tmp0=arg1;}}catch(error){return tmp0;}}`,
 ];
 for(const body of cases){const output=simplifyReadableAst(body,['arg0','arg1']);
  for(const value of [false,true,()=>{throw 'marker';},()=>3])
   assert.equal(evaluate(output,{},['arg0','arg1'])(value,19),evaluate(body,{},['arg0','arg1'])(value,19),output);
 }
});

test('sibling declarations with the same spelling simplify independently and preserve getter order',()=>{
 const source=`{if(arg0){const tmp20=arg1.left;return tmp20;}else{const tmp20=arg1.right;return tmp20;}}`;
 const output=simplifyReadableAst(source,['arg0','arg1']);
 assert.doesNotMatch(output,/\btmp20\b/);
 for(const flag of [true,false]){
  const seen:string[]=[],object={get left(){seen.push('left');return 3},get right(){seen.push('right');return 7}};
  assert.equal(evaluate(output,{},['arg0','arg1'])(flag,object),flag?3:7);
  assert.deepEqual(seen,[flag?'left':'right']);
 }
});

test('forwarding respects shadows of RHS references and captured snapshots',()=>{
 const cases=[
  `{const tmp0=arg0;{let arg0=9;return tmp0;}}`,
  `{let tmp0=arg0.value;arg0.change();return tmp0;}`,
  `{const tmp0=arg0;const read=()=>tmp0;arg0=9;return read();}`,
 ];
 for(const source of cases){
  const output=simplifyReadableAst(source,['arg0']);
  const object=()=>({value:3,change(){this.value=8}});
  assert.equal(JSON.stringify(evaluate(output)(object())),JSON.stringify(evaluate(source)(object())));
 }
 const shadow=`{const tmp0=arg0;{let arg0=9;return tmp0;}}`;
 assert.equal(evaluate(simplifyReadableAst(shadow,['arg0']))(4),4);
});

test('scoped copies and boolean choices remove plumbing without moving effects',()=>{
 const source=`{ let tmp0; let tmp1; let phi0; tmp0 = arg0; tmp1 = tmp0; if (tmp1) { phi0 = false; } else { phi0 = true; } return phi0; }`;
 const output=simplifyReadableAst(source,['arg0']);assert.doesNotMatch(output,/let tmp0|let tmp1|if \(/);
 for(const value of [false,true,null,0,'',{},3])assert.equal(evaluate(output)(value),evaluate(source)(value));
 const getter=`{ let tmp0; tmp0 = arg0.value; return tmp0; }`;
 const result=simplifyReadableAst(getter,['arg0']);let reads=0;assert.equal(evaluate(result)({get value(){reads++;return 4}}),4);assert.equal(reads,1);
});

test('leaves snapshots, mutable arguments, branches and catch scopes intact',()=>{
 const cases=[
  `{ let tmp0; tmp0 = arg0.value; arg0.change(); return tmp0; }`,
  `{ let tmp0; tmp0 = arg0; arg0 = 9; return tmp0; }`,
  `{ let tmp0; if(arg0) { tmp0 = 8; } return tmp0; }`,
  `{ let phi0; try { arg0(); } catch(error) { phi0=error; } return phi0; }`,
  `{ let tmp0; tmp0 = live; mutate(); return tmp0; }`,
  `{ let tmp0; tmp0 = later; const later = 3; return tmp0; }`,
 ];
 for(const source of cases){
  const output=simplifyReadableAst(source,['arg0']);
  const run=(body:string)=>{let live=1;const context={get live(){return live},mutate(){live=9}};
   const fn=evaluate(body,context);const object={value:1,change(){this.value=9}};
   const results=[];for(const value of [false,true,object,()=>{throw 'marker'}])try{{const result=fn(value);results.push(result===value?'same-argument':result&&typeof result==='object'&&typeof result.name==='string'?result.name:result)}}catch(error){results.push((error as Error).name??error)}return results};
  assert.deepEqual(run(output),run(source),output);
 }
});

test('direct calls preserve this and do not repeat member getters or bind standalone calls',()=>{
 const body=`{ return __ark_call((arg0.method), arg0, [arg1]); }`,output=simplifyReadableAst(body,['arg0','arg1']);
 assert.doesNotMatch(output,/__ark_call/);
 let reads=0;const object={value:4,get method(){reads++;return function(this:any,x:number){return this.value+x}}};
 const helpers={__ark_call:(fn:Function,receiver:unknown,args:unknown[])=>Reflect.apply(fn,receiver,args)};
 assert.equal(evaluate(output,helpers,['arg0','arg1'])(object,3),7);assert.equal(reads,1);
 const snapshot=`{ const tmp0 = arg0.method; arg0.method = () => 99; return __ark_call(tmp0,arg0,[]); }`;
 const restored=simplifyReadableAst(snapshot,['arg0']);assert.match(restored,/__ark_call/);
 const indirect=`{ const tmp0 = arg0.method; return tmp0(); }`;
 const fn=evaluate(simplifyReadableAst(indirect,['arg0']));assert.equal(fn({method:function(this:any){return this===undefined}}),true);
});

test('constructors, coercion and capture boundaries remain observable',()=>{
 const source=`{ return __ark_construct(arg0, [arg1]); }`,output=simplifyReadableAst(source,['arg0','arg1']);assert.match(output,/new arg0/);
 function Parent(this:any,value:unknown){this.value=value;this.target=new.target}
 const obj=evaluate(output,{},['arg0','arg1'])(Parent,3);assert.equal(obj.value,3);assert.equal(obj.target,Parent);
 const captured=`{ let tmp0; tmp0=arg0; const callback=()=>tmp0; arg0=9; return callback(); }`;
 assert.equal(evaluate(simplifyReadableAst(captured,['arg0']))(2),2);
 const coerce=`{ return (arg0 + ""); }`;let conversions=0;
 const fn=evaluate(simplifyReadableAst(coerce,['arg0']));assert.equal(fn({toString(){conversions++;return 'x'}}),'x');assert.equal(conversions,1);
 const text=`{ return (("value:" + arg0) + ""); }`;assert.doesNotMatch(simplifyReadableAst(text,['arg0']),/\+ ""/);
});

test('adjacent alias chains never duplicate a fresh object or its factory',()=>{
 const source=`{const tmp4=arg0();const tmp0=tmp4;tmp0.value=7;return [tmp0,tmp0,{tmp0}];}`;
 let calls=0;const output=simplifyReadableAst(source,['arg0']);
 const result=evaluate(output)(()=>{calls++;return {value:1}});
 assert.equal(calls,1);assert.equal(result[0],result[1]);assert.equal(result[0],result[2].tmp0);assert.equal(result[0].value,7);
});

test('preserves constructor/callee precedence and the order of getter and argument effects',()=>{
 const source=`{ return __ark_construct(arg0(), [arg1()]); }`,events:string[]=[];
 function Target(this:any,value:unknown){events.push('construct');this.value=value}
 const factory=()=>{events.push('factory');return Target},argument=()=>{events.push('argument');return 6};
 const helpers={__ark_construct:(ctor:any,args:any[])=>Reflect.construct(ctor,args)};
 const output=simplifyReadableAst(source,['arg0','arg1']);
 assert.equal(evaluate(output,helpers,['arg0','arg1'])(factory,argument).value,6);
 assert.deepEqual(events,['factory','argument','construct']);
 events.length=0;
 const indirect=`{ const tmp0=arg0.method; return __ark_call(tmp0,arg0,[arg1()]); }`;
 const object={get method(){events.push('get');return function(this:any,value:unknown){events.push('call');assert.equal(this,object);return value}}};
 const fn=evaluate(simplifyReadableAst(indirect,['arg0','arg1']),{__ark_call:(fn:any,receiver:any,args:any[])=>Reflect.apply(fn,receiver,args)},['arg0','arg1']);
 assert.equal(fn(object,argument),6);assert.deepEqual(events,['get','argument','call']);
});

test('helper argument forwarding preserves getter order, snapshots and short-circuit execution',()=>{
 const body=`{const tmp0=arg0.first;const tmp1=arg0.second;return __ark_call(arg1,void 0,[tmp0,tmp1]);}`;
 const output=simplifyReadableAst(body,['arg0','arg1']);const events:string[]=[];
 const result=evaluate(output,{__ark_call:(fn:any,receiver:any,args:any[])=>Reflect.apply(fn,receiver,args)},['arg0','arg1'])(
  {get first(){events.push('first');return 3},get second(){events.push('second');return 4}},(a:number,b:number)=>a+b);
 assert.equal(result,7);assert.deepEqual(events,['first','second']);
 assert.ok(output.length<body.length+25,output);
 const conditional=`{const tmp0=arg0();return arg1&&tmp0;}`;
 let calls=0;assert.equal(evaluate(simplifyReadableAst(conditional,['arg0','arg1']),{},['arg0','arg1'])(()=>{calls++;return 9},false),false);assert.equal(calls,1);
 const dynamic=`{const tmp0=arg0;eval("arg0=9");return tmp0;}`;
 assert.equal(simplifyReadableAst(dynamic,['arg0']),dynamic);
});

test('only hoists common branch-tail copies with stable values and enclosing bindings',()=>{
 const source=`{let phi0;let phi1;if(arg0){arg1('yes');phi0=this;phi1=arg2;}else{arg1('no');phi0=this;phi1=arg2;}return [phi0,phi1];}`;
 const output=simplifyReadableAst(source,['arg0','arg1','arg2']);assert.doesNotMatch(output,/let phi0|let phi1/);
 const receiver={marker:1},events:string[]=[];
 const result=evaluate(output,{},['arg0','arg1','arg2']).call(receiver,true,(value:string)=>events.push(value),4);
 assert.equal(result[0],receiver);assert.equal(result[1],4);assert.deepEqual(events,['yes']);
 const unstable=`{let phi0;if(arg0){phi0=arg1.value;}else{phi0=arg1.value;}return phi0;}`;
 let reads=0;const fn=evaluate(simplifyReadableAst(unstable,['arg0','arg1']),{},['arg0','arg1']);
 assert.equal(fn(false,{get value(){reads++;return 6}}),6);assert.equal(reads,1);
});

test('a shadowed undefined binding is not the undefined receiver intrinsic',()=>{
 const source=`{return __ark_call(arg0,undefined,[]);}`,receiver={marker:true};
 const output=simplifyReadableAst(source,['arg0','undefined']);
 const fn=evaluate(output,{__ark_call:(fn:any,receiver:any,args:any[])=>Reflect.apply(fn,receiver,args)},['arg0','undefined']);
 assert.equal(fn(function(this:unknown){return this},receiver),receiver);
});

test('equal branch copies require definite assignment on every readable path',()=>{
 const source=`{let phi0;let phi1;if(arg0){phi0=this;phi1=arg1;}else{phi0=this;phi1=arg1;}arg2();return [phi0,phi1];}`;
 const output=simplifyReadableAst(source,['arg0','arg1','arg2']);assert.doesNotMatch(output,/let phi0|let phi1/);
 const receiver={};for(const condition of [true,false]){const result=evaluate(output,{},['arg0','arg1','arg2']).call(receiver,condition,4,()=>{});assert.equal(result[0],receiver);assert.equal(result[1],4)}
 const missing=`{let phi0;if(arg0){phi0=3;}else if(arg1){phi0=3;}return phi0;}`;
 for(const a of [false,true])for(const b of [false,true])assert.equal(evaluate(simplifyReadableAst(missing,['arg0','arg1']),{},['arg0','arg1'])(a,b),evaluate(missing,{},['arg0','arg1'])(a,b));
 const loop=`{let phi0;while(arg0()){phi0=3;}return phi0;}`;
 assert.equal(evaluate(simplifyReadableAst(loop,['arg0']))(()=>false),undefined);
 const caught=`{let phi0;try{arg0();phi0=3;}catch(error){arg1(phi0);phi0=3;}return phi0;}`;
 const run=(body:string)=>{const seen:unknown[]=[];const result=evaluate(body,{},['arg0','arg1'])(()=>{throw 'marker'},(x:unknown)=>seen.push(x));return [result,...seen]};
 assert.deepEqual(run(simplifyReadableAst(caught,['arg0','arg1'])),[3,undefined]);
 const early=`{let phi0;arg1(phi0);if(arg0){phi0=3;}else{phi0=3;}return phi0;}`,seen:unknown[]=[];
 assert.equal(evaluate(simplifyReadableAst(early,['arg0','arg1']),{},['arg0','arg1'])(false,(value:unknown)=>seen.push(value)),3);assert.deepEqual(seen,[undefined]);
 const unbraced=`{let phi0;if(arg0)phi0=3;else phi0=3;return phi0;}`;
 assert.equal(evaluate(simplifyReadableAst(unbraced,['arg0']))(false),3);
 const changed=`{let phi0;if(arg0){phi0=arg1;}else{phi0=arg1;}arg1=9;return phi0;}`;
 assert.equal(evaluate(simplifyReadableAst(changed,['arg0','arg1']),{},['arg0','arg1'])(true,4),4);
 const composed=`{let tmp0;let phi0;tmp0=arg1;if(arg0){phi0=tmp0;}else{phi0=tmp0;}return phi0;}`;
 const composedOutput=simplifyReadableAst(composed,['arg0','arg1']);
 for(const condition of [true,false])assert.equal(evaluate(composedOutput,{},['arg0','arg1'])(condition,4),4);
 const choice=`{let phi0;let tmp0;tmp0=arg0.value;if(tmp0){phi0=tmp0;}else{phi0=arg1();}return phi0;}`;
 const choiceOutput=simplifyReadableAst(choice,['arg0','arg1']);assert.match(choiceOutput,/\|\|/);
 let reads=0,calls=0;assert.equal(evaluate(choiceOutput,{},['arg0','arg1'])({get value(){reads++;return 7}},()=>{calls++;return 9}),7);assert.equal(reads,1);assert.equal(calls,0);
});

test('unused forwarding writes preserve getter effects and exception timing',()=>{
 const source=`{let tmp0;tmp0=void 0;tmp0=arg0.value;return 4;}`,output=simplifyReadableAst(source,['arg0']);
 assert.doesNotMatch(output,/let tmp0|tmp0 =/);let reads=0;
 assert.equal(evaluate(output)({get value(){reads++;return 3}}),4);assert.equal(reads,1);
 const error={};assert.throws(()=>evaluate(output)({get value(){throw error}}),x=>x===error);
 const snapshot=`{const tmp0=arg0.value;arg1.method(tmp0);}`;
 const retained=simplifyReadableAst(snapshot,['arg0','arg1']);assert.match(retained,/const tmp0/);
 const events:string[]=[];evaluate(retained,{},['arg0','arg1'])({get value(){events.push('value');return 3}},{get method(){events.push('method');return ()=>events.push('call')}});
 assert.deepEqual(events,['value','method','call']);
});

test('adjacent conditional forwarding evaluates getters once, with no loop movement',()=>{
 const source=`{const tmp0=arg0.value;if(tmp0){return 4;}return 3;}`,output=simplifyReadableAst(source,['arg0']);
 assert.doesNotMatch(output,/const tmp0/);let reads=0;assert.equal(evaluate(output)({get value(){reads++;return true}}),4);assert.equal(reads,1);
 const loop=`{const tmp0=arg0();while(tmp0){return 3;}return 4;}`;assert.match(simplifyReadableAst(loop,['arg0']),/const tmp0/);
 const destructured=`{const tmp0=arg0;[arg0]=[9];return tmp0;}`;
 assert.equal(evaluate(simplifyReadableAst(destructured,['arg0']))(4),4);
 const earlyThis=`{let tmp0;tmp0=this;super();}`;
 const recoveredThis=simplifyReadableAst(earlyThis);
 for(const body of[earlyThis,recoveredThis])assert.throws(()=>runInNewContext(`new(class extends class{} {constructor()${body}})()`),error=>(error as Error).name==='ReferenceError');
 const unused=`{const tmp0=arg0.value;return 3;}`,events:string[]=[];
 assert.equal(evaluate(simplifyReadableAst(unused,['arg0']))({get value(){events.push('get');return 9}}),3);assert.deepEqual(events,['get']);
});

test('class super calls keep the home object, receiver and getter count',()=>{
 const body=`{return __ark_call(__ark_superGet(method,this,"value"),this,[arg0]);}`;
 const output=simplifyReadableAst(body,['arg0'],[],true);assert.match(output,/super\.value\(arg0\)/);
 let reads=0;class Parent { x=3;get value(){reads++;return function(this:Parent,input:number){return this.x+input}} }
 const Child=runInNewContext(`(Parent=>class extends Parent { method(arg0) ${output} })`)(Parent);
 assert.equal(new Child().method(4),7);assert.equal(reads,1);
 assert.match(simplifyReadableAst(body,['arg0']),/__ark_superGet/);
 const effectful=`{return __ark_call(__ark_superGet(arg0(),this,"value"),this,[]);}`;
 assert.match(simplifyReadableAst(effectful,['arg0'],[],true),/__ark_superGet\(arg0\(\)/);
});

test('ABI member identities and captured receivers recover super without accepting mutable captures', () => {
 const transform=(mutation:string,initial='receiver=this;')=>{
  const source=ts.createSourceFile('method.js',`function method(arg0){let receiver;${initial}${mutation}
   observe();const tmp0=receiver;return __ark_call(__ark_superGet(Child.prototype["method"],tmp0,"value"),tmp0,[arg0]);}`,ts.ScriptTarget.ES2022,true,ts.ScriptKind.JS);
  const fn=source.statements[0] as ts.FunctionDeclaration;
  const self=ts.factory.createElementAccessExpression(ts.factory.createPropertyAccessExpression(ts.factory.createIdentifier('Child'),'prototype'),ts.factory.createStringLiteral('method'));
  const block=simplifyReadableBlock(fn.body!,['arg0'],[],true,undefined,{methodSelf:self,thisInitialized:true});
  return ts.createPrinter().printNode(ts.EmitHint.Unspecified,block,source);
 };
 assert.match(transform('save(()=>receiver);'),/super\.value\(arg0\)/);
 assert.match(transform('save(()=>{receiver=arg0;});'),/__ark_superGet/);
 assert.match(transform('[receiver]=arg0;'),/__ark_superGet/);
 assert.match(transform('', 'if(arg0)receiver=this;'),/__ark_superGet/);
});

test('nested no-else ifs fold into && with precedence and optional-call preservation', () => {
 const nested = `{ if (arg0) { if (arg1) { return 1; } } return 2; }`;
 const folded = simplifyReadableAst(nested, ['arg0', 'arg1']);
 assert.match(folded, /if \(arg0 && arg1\)/);
 assert.equal(evaluate(folded, {}, ['arg0', 'arg1'])(true, true), 1);
 assert.equal(evaluate(folded, {}, ['arg0', 'arg1'])(true, false), 2);
 assert.equal(evaluate(folded, {}, ['arg0', 'arg1'])(false, true), 2);

 // Lower-precedence conditions (||, ??) must be parenthesized to preserve semantics and syntax.
 const prec = `{ if (arg0 || arg1) { if (arg2 ?? false) { return 1; } } return 2; }`;
 const precOut = simplifyReadableAst(prec, ['arg0', 'arg1', 'arg2']);
 assert.match(precOut, /\(arg0 \|\| arg1\) && \(arg2 \?\? false\)/);
 assert.equal(evaluate(precOut, {}, ['arg0', 'arg1', 'arg2'])(false, true, true), 1);
 assert.equal(evaluate(precOut, {}, ['arg0', 'arg1', 'arg2'])(false, false, true), 2);

 // Nested if with an else clause must never be merged into &&.
 const withElse = `{ if (arg0) { if (arg1) { return 1; } else { return 3; } } return 2; }`;
 const withElseOut = simplifyReadableAst(withElse, ['arg0', 'arg1']);
 assert.equal(evaluate(withElseOut, {}, ['arg0', 'arg1'])(true, false), 3);
 assert.equal(evaluate(withElseOut, {}, ['arg0', 'arg1'])(false, false), 2);

 // Optional call chains nested inside another if still recover `?.()`.
 const opt = `{ if (arg0) { if (arg1 !== null) { if (arg1 !== void 0) { arg1.run(); } } } }`;
 const optOut = simplifyReadableAst(opt, ['arg0', 'arg1']);
 assert.match(optOut, /arg1\?\.run\(\)/);
});

test('cross-layer semantic fact channel preserves facts on equivalence and conservatively invalidates on relocate/mutate/copy', () => {
 const baseNode = ts.factory.createIdentifier('tag');
 const peerNode = ts.factory.createIdentifier('other');
 const table = new WeakMap<ts.Node, ReturnType<ReadableNodeOrigins['get']>>();
 table.set(baseNode, [{
  functionEntityKey: 'fn:1',
  operationIds: ['op:1'],
  originSetIds: ['origin:1'],
  bindingIds: ['bind:1'],
  cellIds: ['cell:1'],
  semanticFacts: {
   mayThrow: false,
   mayInvokeUserCode: false,
   dependsOnThisOrHomeObject: false,
   exceptionDomain: 'handler:10',
   initializedProven: true,
  },
 }]);
 table.set(peerNode, [{
  functionEntityKey: 'fn:1',
  operationIds: ['op:2'],
  originSetIds: ['origin:2'],
  bindingIds: [],
  cellIds: [],
  semanticFacts: {
   mayThrow: true,
   mayInvokeUserCode: true,
   dependsOnThisOrHomeObject: false,
   exceptionDomain: 'handler:10',
   initializedProven: false,
  },
 }]);
 const origins: ReadableNodeOrigins = { get: n => table.get(n) ?? [] };

 const reused = ts.factory.createIdentifier('reused');
 table.set(reused, table.get(baseNode)!);
 retainRewriteOrigins(ts.factory.createIdentifier('noFacts'), reused, 'relocate-across-block');
 assert.equal(readableNodeSemanticFacts(reused, origins)?.initializedProven, false);
 assert.equal(readableNodeSemanticFacts(reused, origins)?.exceptionDomain, null);
 assert.equal(readableNodeEvidence(reused, origins).length, 1);
 const inPlace = ts.factory.createIdentifier('inPlace');
 table.set(inPlace, table.get(baseNode)!);
 retainRewriteOrigins(inPlace, inPlace, 'mutate-write');
 assert.equal(readableNodeSemanticFacts(inPlace, origins)?.initializedProven, false);

 // 1. Equivalence preserves all facts and exception domain equality.
 const equiv = ts.factory.createParenthesizedExpression(baseNode);
 retainRewriteOrigins(baseNode, equiv, 'equivalence');
 assert.equal(readableNodeSemanticFacts(equiv, origins)?.initializedProven, true);
 assert.equal(readableNodeSemanticFacts(equiv, origins)?.exceptionDomain, 'handler:10');
 assert.equal(sameExceptionDomain(equiv, peerNode, origins), true);

 // 2. Relocating across blocks invalidates initializedProven and exceptionDomain, while keeping origins.
 const relocated = ts.factory.createIdentifier('tag');
 retainRewriteOrigins(baseNode, relocated, 'relocate-across-block');
 assert.equal(readableNodeEvidence(relocated, origins).length, 1);
 assert.equal(readableNodeSemanticFacts(relocated, origins)?.initializedProven, false);
 assert.equal(readableNodeSemanticFacts(relocated, origins)?.exceptionDomain, null);
 assert.equal(sameExceptionDomain(relocated, peerNode, origins), false);

 // 3. Mutating a write invalidates initializedProven.
 const mutated = ts.factory.createIdentifier('tag');
 retainRewriteOrigins(baseNode, mutated, 'mutate-write');
 assert.equal(readableNodeSemanticFacts(mutated, origins)?.initializedProven, false);
 assert.equal(readableNodeSemanticFacts(mutated, origins)?.exceptionDomain, 'handler:10');

 // 4. copyExpression records copy-node invalidation: keeps origins/effects, invalidates position-specific init proof.
 let copied!: ts.Expression;
 ts.transform(baseNode, [ctx => root => { copied = copyExpression(root as ts.Expression, ctx); return root; }]).dispose();
 assert.equal(readableNodeEvidence(copied, origins).length, 1);
 assert.equal(readableNodeSemanticFacts(copied, origins)?.mayThrow, false);
 assert.equal(readableNodeSemanticFacts(copied, origins)?.initializedProven, false);

 // 5. Binding identities distinguish hoisted functions (no TDZ) from classes (TDZ).
 const identities = new Map<string, ReadableBindingIdentity>([
  ['helperFn', { name: 'helperFn', kind: 'hoisted-function', liveBinding: true, readonly: false, hasTdz: false, hoisted: true }],
  ['MyClass', { name: 'MyClass', kind: 'tdz-class', liveBinding: true, readonly: false, hasTdz: true, hoisted: false }],
 ]);
 assert.equal(isInitializationProvenAt(ts.factory.createIdentifier('helperFn'), undefined, identities), true);
 assert.equal(isInitializationProvenAt(ts.factory.createIdentifier('MyClass'), undefined, identities), false);
});

test('TDZ guard cleanup respects bindingIdentities, hole-initialized classes, and invalidated semantic facts', () => {
 const printBlock = (body: string, moduleBindings: readonly string[], options: Parameters<typeof simplifyReadableBlock>[5]) => {
  const sf = ts.createSourceFile('t.js', `function __body() ${body}`, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
  const fn = sf.statements[0] as ts.FunctionDeclaration;
  const out = simplifyReadableBlock(fn.body!, [], moduleBindings, false, undefined, options);
  return ts.createPrinter({ newLine: ts.NewLineKind.LineFeed }).printNode(ts.EmitHint.Unspecified, out, sf);
 };
 const identities = new Map<string, ReadableBindingIdentity>([
  ['hoistedFn', { name: 'hoistedFn', kind: 'hoisted-function', liveBinding: true, readonly: false, hasTdz: false, hoisted: true, initializedBeforeEntry: true }],
  ['HoleClass', { name: 'HoleClass', kind: 'tdz-class', liveBinding: true, readonly: false, hasTdz: true, hoisted: false }],
  ['mutableSlot', { name: 'mutableSlot', kind: 'module-local-slot', liveBinding: true, readonly: false, hasTdz: true, hoisted: false }],
 ]);
 // Hoisted function guard is stripped even without moduleBindings.
 assert.doesNotMatch(printBlock('{ return __ark_definedLexical(hoistedFn, "hoistedFn"); }', [], { bindingIdentities: identities }), /__ark_definedLexical/);
 // Hole-initialized class (excluded from native moduleBindings) MUST keep TDZ guard.
 assert.match(printBlock('{ return __ark_definedLexical(HoleClass, "HoleClass"); }', [], { bindingIdentities: identities }), /__ark_definedLexical/);
 // Mutable module-local-slot MUST keep TDZ guard even if listed in moduleBindings.
 assert.match(printBlock('{ return __ark_definedLexical(mutableSlot, "mutableSlot"); }', ['mutableSlot'], { bindingIdentities: identities }), /__ark_definedLexical/);

 // Semantic fact initializedProven=true strips guard; after relocate-across-block invalidation, guard is retained.
 const sf1 = ts.createSourceFile('f1.js', 'function __body() { return __ark_definedLexical(captured, "captured"); }', ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
 const fn1 = sf1.statements[0] as ts.FunctionDeclaration;
 const guard1 = (fn1.body!.statements[0] as ts.ReturnStatement).expression as ts.CallExpression;
 const table = new WeakMap<ts.Node, ReturnType<ReadableNodeOrigins['get']>>();
 table.set(guard1, [{
  functionEntityKey: 'fn:1', operationIds: ['op:g'], originSetIds: ['o:g'], bindingIds: [], cellIds: ['c:1'],
  semanticFacts: { mayThrow: false, mayInvokeUserCode: false, dependsOnThisOrHomeObject: false, exceptionDomain: null, initializedProven: true },
 }]);
 const origins: ReadableNodeOrigins = { get: n => table.get(n) ?? [] };
 const cleaned = simplifyReadableBlock(fn1.body!, [], [], false, undefined, { origins });
 assert.doesNotMatch(ts.createPrinter().printNode(ts.EmitHint.Unspecified, cleaned, sf1), /__ark_definedLexical/);

 const sf2 = ts.createSourceFile('f2.js', 'function __body() { return __ark_definedLexical(captured, "captured"); }', ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
 const fn2 = sf2.statements[0] as ts.FunctionDeclaration;
 const guard2 = (fn2.body!.statements[0] as ts.ReturnStatement).expression as ts.CallExpression;
 retainRewriteOrigins(guard1, guard2, 'relocate-across-block');
 const degraded = simplifyReadableBlock(fn2.body!, [], [], false, undefined, { origins });
 assert.match(ts.createPrinter().printNode(ts.EmitHint.Unspecified, degraded, sf2), /__ark_definedLexical/);
});

test('local method-call fallback requires matching non-invalidated exception domain and refuses mutable live module receiver', () => {
 const runWithFacts = (body: string, params: readonly string[], calleeDomain: string | null, callDomain: string | null, invalidateCallee = false, bindingIdentities?: ReadonlyMap<string, ReadableBindingIdentity>) => {
  const sf = ts.createSourceFile('c.js', `function __body(${params.join(',')}) ${body}`, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
  const fn = sf.statements[0] as ts.FunctionDeclaration;
  const callExpr = (fn.body!.statements[0] as ts.ReturnStatement).expression as ts.CallExpression;
  const calleeExpr = callExpr.arguments[0]!;
  const table = new WeakMap<ts.Node, ReturnType<ReadableNodeOrigins['get']>>();
  const calleeOriginNode = invalidateCallee ? ts.factory.createIdentifier('orig') : calleeExpr;
  if (invalidateCallee) retainRewriteOrigins(calleeOriginNode, calleeExpr, 'relocate-across-block');
  table.set(calleeOriginNode, [{
   functionEntityKey: 'fn:1', operationIds: ['op:1'], originSetIds: ['o:1'], bindingIds: [], cellIds: [],
   semanticFacts: { mayThrow: true, mayInvokeUserCode: true, dependsOnThisOrHomeObject: false, exceptionDomain: calleeDomain, initializedProven: false },
  }]);
  table.set(callExpr, [{
   functionEntityKey: 'fn:1', operationIds: ['op:2'], originSetIds: ['o:2'], bindingIds: [], cellIds: [],
   semanticFacts: { mayThrow: true, mayInvokeUserCode: true, dependsOnThisOrHomeObject: false, exceptionDomain: callDomain, initializedProven: false },
  }]);
  const origins: ReadableNodeOrigins = { get: n => table.get(n) ?? [] };
  const out = simplifyReadableBlock(fn.body!, params, [], false, undefined, { origins, ...(bindingIdentities ? { bindingIdentities } : {}) });
  return ts.createPrinter().printNode(ts.EmitHint.Unspecified, out, sf);
 };
 // Same exception domain fuses cleanly.
 assert.match(runWithFacts('{ return __ark_call(arg0.run, arg0, [1]); }', ['arg0'], 'h1', 'h1'), /arg0\.run\(1\)/);
 // Different exception domains refuse fusion.
 assert.match(runWithFacts('{ return __ark_call(arg0.run, arg0, [1]); }', ['arg0'], 'h1', 'h2'), /__ark_call/);
 // Invalidated exception domain (relocate-across-block) refuses fusion.
 assert.match(runWithFacts('{ return __ark_call(arg0.run, arg0, [1]); }', ['arg0'], 'h1', 'h1', true), /__ark_call/);
 // Mutable module-local-slot receiver refuses fusion even in same exception domain.
 const modIdentities = new Map<string, ReadableBindingIdentity>([
  ['modObj', { name: 'modObj', kind: 'module-local-slot', liveBinding: true, readonly: false, hasTdz: true, hoisted: false }],
 ]);
 assert.match(runWithFacts('{ return __ark_call(modObj.run, modObj, [1]); }', [], '', '', false, modIdentities), /__ark_call/);
});

test('nullish double checks fold call chains, optional-call chains, and != null guards soundly', () => {
 // 1. Nested nullish ternary with method call and chained calls -> optional chain
 const callTernary = `{ return null !== arg0 ? (void 0 !== arg0 ? arg0.getMainWindowSync() : void 0) : void 0; }`;
 const callTernaryOut = simplifyReadableAst(callTernary, ['arg0']);
 assert.match(callTernaryOut, /arg0\?\.getMainWindowSync\(\)/);
 assert.equal(evaluate(callTernaryOut)(null), undefined);
 assert.equal(evaluate(callTernaryOut)(undefined), undefined);
 assert.equal(evaluate(callTernaryOut)({ getMainWindowSync: () => 42 }), 42);

 // Reversed === ternary with multi-step chain + direct optional call
 const eqChain = `{ return null === arg0 ? void 0 : (void 0 === arg0 ? void 0 : arg0.a.b(arg1()).c); }`;
 const eqChainOut = simplifyReadableAst(eqChain, ['arg0', 'arg1']);
 assert.match(eqChainOut, /arg0\?\.a\.b\(arg1\(\)\)\.c/);
 let argCalls = 0;
 assert.equal(evaluate(eqChainOut, {}, ['arg0', 'arg1'])(null, () => { argCalls++; return 1; }), undefined);
 assert.equal(argCalls, 0);
 assert.equal(evaluate(eqChainOut, {}, ['arg0', 'arg1'])({ a: { b: (x: number) => ({ c: x + 1 }) } }, () => { argCalls++; return 5; }), 6);
 assert.equal(argCalls, 1);

 const directCall = `{ return null !== arg0 ? (void 0 !== arg0 ? arg0(7) : void 0) : void 0; }`;
 const directCallOut = simplifyReadableAst(directCall, ['arg0']);
 assert.match(directCallOut, /arg0\?\.\(7\)/);
 assert.equal(evaluate(directCallOut)(null), undefined);
 assert.equal(evaluate(directCallOut)((x: number) => x * 2), 14);

 // 2. Nested nullish if around chained call -> optional call chain
 const chainedIf = `{ if (null !== arg0) { if (void 0 !== arg0) { arg0.setWindow(arg1).catch(arg2); } } }`;
 const chainedIfOut = simplifyReadableAst(chainedIf, ['arg0', 'arg1', 'arg2']);
 assert.match(chainedIfOut, /arg0\?\.setWindow\(arg1\)\.catch\(arg2\)/);
 const events: string[] = [];
 evaluate(chainedIfOut, {}, ['arg0', 'arg1', 'arg2'])(null, 1, () => { events.push('catch'); });
 assert.equal(events.length, 0);
 evaluate(chainedIfOut, {}, ['arg0', 'arg1', 'arg2'])({ setWindow: (v: number) => ({ catch: (cb: () => void) => { events.push(`set:${v}`); cb(); } }) }, 9, () => { events.push('catch'); });
 assert.deepEqual(events, ['set:9', 'catch']);

 // 3. Multi-statement nested nullish if collapses into `!= null`
 const multiStmt = `{ if (null !== arg0) { if (void 0 !== arg0) { arg1(arg0); arg2(arg0); } } }`;
 const multiStmtOut = simplifyReadableAst(multiStmt, ['arg0', 'arg1', 'arg2']);
 assert.match(multiStmtOut, /if \(arg0 != null\)/);
 for (const val of [null, undefined, 0, '', false, 1]) {
  const a: unknown[] = [], b: unknown[] = [];
  evaluate(multiStmt, {}, ['arg0', 'arg1', 'arg2'])(val, (x: unknown) => a.push(x), (x: unknown) => a.push(x));
  evaluate(multiStmtOut, {}, ['arg0', 'arg1', 'arg2'])(val, (x: unknown) => b.push(x), (x: unknown) => b.push(x));
  assert.deepEqual(b, a);
 }
});

test('constant boolean conditions eliminate dead branches while preserving hoisted and block-scoped declarations', () => {
 // Namespace IIFE pattern: if (void 0) { ... } else { ... }
 const ns = `{ let phi1; if (void 0) { phi1 = arg0; } else { arg0 = {}; phi1 = arg0; } return phi1; }`;
 const nsOut = simplifyReadableAst(ns, ['arg0']);
 assert.doesNotMatch(nsOut, /if\s*\(/);
 assert.equal(JSON.stringify(evaluate(nsOut)(undefined)), '{}');

 // Empty dead branch removed cleanly
 const deadOnly = `{ if (false) { arg0(); } return 1; }`;
 const deadOnlyOut = simplifyReadableAst(deadOnly, ['arg0']);
 assert.doesNotMatch(deadOnlyOut, /if\s*\(/);
 assert.equal(evaluate(deadOnlyOut)(() => { throw new Error('dead'); }), 1);

 // Dead branch containing hoisted var/function MUST NOT be dropped
 const hoistedVar = `{ if (false) { var x = 1; } return typeof x; }`;
 const hoistedVarOut = simplifyReadableAst(hoistedVar, []);
 assert.equal(evaluate(hoistedVarOut, {}, [])(), 'undefined');
 assert.match(hoistedVarOut, /var x/);

 const hoistedFn = `{ if (void 0) { function f() { return 1; } } return typeof f; }`;
 const hoistedFnOut = simplifyReadableAst(hoistedFn, []);
 assert.equal(evaluate(hoistedFnOut, {}, [])(), evaluate(hoistedFn, {}, [])());
 assert.match(hoistedFnOut, /function f/);

 // Live branch with block-scoped let MUST preserve block scope to avoid collision
 const blockScoped = `{ let x = 1; if (true) { let x = 2; arg0(x); } return x; }`;
 const blockScopedOut = simplifyReadableAst(blockScoped, ['arg0']);
 const seen: number[] = [];
 assert.equal(evaluate(blockScopedOut)((v: number) => seen.push(v)), 1);
 assert.deepEqual(seen, [2]);

 // Labeled if MUST NOT strip the label target
 const labeled = `{ lbl: if (true) { if (arg0) break lbl; return 1; } return 2; }`;
 const labeledOut = simplifyReadableAst(labeled, ['arg0']);
 assert.equal(evaluate(labeledOut)(true), 2);
 assert.equal(evaluate(labeledOut)(false), 1);
});
