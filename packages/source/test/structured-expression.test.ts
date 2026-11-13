import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import * as ts from 'typescript';
import { simplifyReadableAst, simplifyReadableBlock, type ReadableOptimizationEvent } from '../src/readable-transforms.js';
import { markReadableEntity } from '../src/readable-ast.js';

const evaluate=(body:string,context:Record<string,unknown>={})=>runInNewContext(`(function(arg0,arg1,arg2)${body})`,context,{timeout:500});
const helpers={__ark_call:(fn:Function,receiver:unknown,args:unknown[])=>Reflect.apply(fn,receiver,args),
 __ark_defineOwn:(receiver:object,key:PropertyKey,value:unknown)=>Object.defineProperty(receiver,key,{value,writable:true,enumerable:true,configurable:true})};

test('reaches each sibling write and recovers optional calls without repeating getters',()=>{
 const body=`{let tmp0;let tmp1;let phi0;if(arg0){tmp0=arg1;tmp1=tmp0.method;
 if(null!==arg2){if(void 0!==arg2){phi0=arg2.value;}else{phi0=void 0;}}else{phi0=void 0;}
 __ark_call(tmp1,tmp0,[phi0]);return;}tmp0=arg1;tmp1=tmp0.method;__ark_call(tmp1,tmp0,[7]);}`;
 const output=simplifyReadableAst(body,['arg0','arg1','arg2']);assert.doesNotMatch(output,/__ark_call|let phi0/);assert.match(output,/\?\./);
 const execute=(source:string,flag:boolean)=>{const log:string[]=[],receiver={get method(){log.push('method');return function(this:unknown,value:unknown){assert.equal(this,receiver);log.push('call:'+value);}}};
  evaluate(source,helpers)(flag,receiver,{get value(){log.push('value');return 4;}});return log;};
 for(const flag of[false,true])assert.deepEqual(execute(output,flag),execute(body,flag));
 const optional=`{let tmp0;tmp0=arg0;if(null!==tmp0){if(void 0!==tmp0){tmp0.method(arg1());}}}`;
 const result=simplifyReadableAst(optional,['arg0','arg1']);assert.match(result,/\?\./);
 for(const nil of[null,undefined]){let calls=0;evaluate(result)(nil,()=>calls++);assert.equal(calls,0);}
});

test('structured aliases preserve loop writes, partial assignment, capture and exception snapshots',()=>{
 const bodies=[
  `{let tmp0=3;let phi0=tmp0;tmp0=8;return phi0;}`,
  `{let tmp0;let phi0;if(arg0){tmp0=3;phi0=tmp0;}else{tmp0=8;phi0=tmp0;}return [phi0,tmp0];}`,
  `{let tmp0=1;for(let i=0;i<3;i++){tmp0=i;}return tmp0;}`,
  `{let tmp0=1;for(tmp0 of [4,5]){}return tmp0;}`,
  `{let tmp0=arg0;let phi0=tmp0;[tmp0]=[9];return phi0;}`,
  `{let tmp0=arg0;let phi0=tmp0;let read=()=>tmp0;tmp0=9;return [phi0,read()];}`,
  `{let tmp0;try{tmp0=arg0;arg1();tmp0=9;}catch(error){return tmp0;}return tmp0;}`,
  `{let tmp0=arg0;return (()=>eval("tmp0"))();}`,
 ];
 for(const body of bodies){const output=simplifyReadableAst(body,['arg0','arg1']);
  for(const value of[false,true,4])for(const throws of[false,true]){
   const call=(source:string)=>{try{return JSON.stringify(evaluate(source)(value,()=>{if(throws)throw 'marker';}));}catch(error){return String(error);}};
   assert.equal(call(output),call(body),output);
  }
 }
});

test('combines conditional fields, short-circuit arguments and tail-exposed literals to a stable fixed point',()=>{
 const bodies=[
  `{let phi0;const tmp0={};if(arg0){phi0=arg1.left;}else{phi0=arg1.right;}__ark_defineOwn(tmp0,"value",phi0);return tmp0;}`,
  `{const tmp0=arg1.method;let phi0;if(arg0){phi0=arg0;}else{phi0=arg2();}return __ark_call(tmp0,arg1,[phi0]);}`,
  `{let phi0;let tmp0;if(null!==arg0){if(void 0!==arg0){phi0=arg0.value;}else{phi0=void 0;}}else{phi0=void 0;}tmp0=phi0;return tmp0;}`,
  `{let tmp0;if(arg0){arg1("yes");tmp0={};__ark_defineOwn(tmp0,"value",arg2());}else{arg1("no");tmp0={};__ark_defineOwn(tmp0,"value",arg2());}return tmp0;}`,
 ];
 for(const [index,body]of bodies.entries()){
  const source=ts.createSourceFile('test.js','function test(arg0,arg1,arg2)'+body,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
  const fn=source.statements[0]as ts.FunctionDeclaration,events:ReadableOptimizationEvent[]=[],metrics={rounds:0,budgetHits:0};
  const block=simplifyReadableBlock(fn.body!,['arg0','arg1','arg2'],[],false,metrics,{observe:event=>events.push(event)});
  const output=ts.createPrinter().printNode(ts.EmitHint.Unspecified,block,source);
  assert.equal(metrics.budgetHits,0);assert.doesNotMatch(output,/__ark_defineOwn|__ark_call|let phi0/);
  if(index===0)assert.match(output,/value.*\?/s);if(index===1)assert.match(output,/\|\|/);if(index===2)assert.match(output,/\?\./);
  const changed=events.filter(event=>event.changed).map(event=>event.phase);
  if(index===0)assert.ok(changed.indexOf('conditions-calls')>=0&&changed.lastIndexOf('values')>changed.indexOf('conditions-calls'),JSON.stringify(changed));
  if(index===3)assert.ok(changed.indexOf('tails')>=0&&changed.lastIndexOf('values')>changed.indexOf('tails'),JSON.stringify(changed));
  for(const flag of[false,true]){
   const execute=(text:string)=>{const log:unknown[]=[],object={get value(){log.push('value');return 4;},get left(){log.push('left');return 6;},get right(){log.push('right');return 7;},
     get method(){log.push('method');return function(this:unknown,value:unknown){assert.equal(this,object);log.push('call');return value;};}};
    const arg1=index===3?(s:string)=>log.push(s):object;
    const result=evaluate(text,helpers)(index===2?object:flag,arg1,()=>{log.push('argument');return 9;});return{log,result:JSON.stringify(result)};};
   assert.deepEqual(execute(output),execute(body),output);
  }
  assert.equal(simplifyReadableAst(output,['arg0','arg1','arg2']),output,'second invocation must not resume unfinished simplification');
 }
});

test('folds strict null/undefined choices to nullish coalescing with lazy fallback',()=>{
 const body=`{let phi0;if(null!==arg0){if(void 0!==arg0){phi0=arg0;}else{phi0=arg1();}}else{phi0=arg1();}return phi0;}`;
 const output=simplifyReadableAst(body,['arg0','arg1']);assert.match(output,/\?\?/);
 for(const value of[null,undefined,false,0,'',4]){let calls=0;const result=evaluate(output)(value,()=>{calls++;return 9;});assert.equal(result,value??9);assert.equal(calls,value==null?1:0);}
});

test('carries a post-argument guard into a native call while retaining the last value snapshot',()=>{
 const body=`{const tmp0=arg0;const tmp1=tmp0.method;const tmp2=arg1.a;const tmp4=arg1.b;const tmp7=arg1.c;
 __ark_definedLexical(arg2,"x");return __ark_call(tmp1,tmp0,[tmp2,tmp4,tmp7]);}`;
 // The production pattern is an expression statement; return the call's value
 // separately so the test exercises that same completion shape.
 const source=body.replace('return __ark_call','arg1.result=__ark_call');
 const output=simplifyReadableAst(source,['arg0','arg1','arg2']);
 for(const fail of['none','c','guard']){
  const execute=(text:string)=>{const log:string[]=[],marker={},values={result:undefined as unknown,
    get a(){log.push('a');return 1;},get b(){log.push('b');return 2;},get c(){log.push('c');if(fail==='c')throw marker;return 3;}};
   const receiver={get method(){log.push('method');return function(this:unknown,...args:unknown[]){assert.equal(this,receiver);log.push('call');values.result=args;return args;};}};
   const guard=()=>{log.push('guard');Object.defineProperty(values,'c',{value:99});if(fail==='guard')throw marker;};
   try{evaluate(text,{...helpers,__ark_definedLexical:guard})(receiver,values,1);return{log,result:JSON.stringify(values.result)};}
   catch(error){assert.equal(error,marker);return{log,result:'marker'};}};
  assert.deepEqual(execute(output),execute(source),output);
 }
 // A bare expression call is packed, rather than an assignment RHS with a
 // potentially observable setter before the call. Both preserve their order.
 const bare=body.replace('return __ark_call','__ark_call'),packed=simplifyReadableAst(bare,['arg0','arg1','arg2']);
 assert.doesNotMatch(packed,/__ark_call/);assert.match(packed,/__ark_definedLexical/);
 const events:string[]=[],receiver={get method(){events.push('method');return(...args:unknown[])=>{events.push('call');assert.deepEqual(args,[1,2,3]);};}},
   values={get a(){events.push('a');return 1;},get b(){events.push('b');return 2;},get c(){events.push('c');return 3;}};
 evaluate(packed,{...helpers,__ark_definedLexical:()=>events.push('guard')})(receiver,values,1);
 assert.deepEqual(events,['method','a','b','c','guard','call']);
});

test('callee inlining preserves a returned function value and an extracted property receiver',()=>{
 const bodies=[`{const tmp0=arg0();return tmp0(arg1);}`,`{const tmp0=arg0.method;return tmp0(arg1);}`];
 for(const body of bodies){const output=simplifyReadableAst(body,['arg0','arg1']);
  const fn=function(this:unknown,value:unknown){'use strict';assert.equal(this,undefined);return value;};
  const input=body.includes('arg0()')?()=>fn:{method:fn};
  assert.equal(evaluate(output)(input,8),8);
 }
});

test('native catch aliases and constructor-local cleanup keep captured errors and pre-super failures',()=>{
 const cases=[
  `{let phi0;try{arg0();}catch(error){phi0=error;return phi0.code;}}`,
  `{let phi0;let tmp10;let phi8;try{arg0();}catch(error){phi0=error;tmp10=phi0;phi8=phi0;phi0;return [tmp10.code,phi8.message];}}`,
  `{let phi0;let saved=[];for(let i=0;i<2;i++){try{arg0();}catch(error){phi0=error;saved.push(()=>phi0);}}return saved.map(read=>read().code);}`,
 ];
 for(const body of cases){const output=simplifyReadableAst(body,['arg0']);
  if(body.includes('tmp10'))assert.doesNotMatch(output,/tmp10|phi8|phi0;/);
  const execute=(text:string)=>{let i=0;return JSON.stringify(evaluate(text)(()=>{throw{code:++i};}));};assert.equal(execute(output),execute(body),output);
 }
 const body=`{let tmp0;tmp0=3;super();this.value=tmp0;}`,output=simplifyReadableAst(body);
 assert.doesNotMatch(output,/tmp0/);assert.equal(runInNewContext(`new(class extends class{} {constructor()${output}})().value`),3);
 const parsed=ts.createSourceFile('method.js','function method(arg0){let phi0;if(arg0){this;phi0=3;}else{this;phi0=4;}return phi0;}',ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
 const method=parsed.statements[0]as ts.FunctionDeclaration;
 const cleaned=ts.createPrinter().printNode(ts.EmitHint.Unspecified,simplifyReadableBlock(method.body!,['arg0'],[],true,undefined,{thisInitialized:true}),parsed);
 assert.doesNotMatch(cleaned,/this;/);for(const flag of[false,true])assert.equal(evaluate(cleaned)(flag),flag?3:4);
});

test('factors the same created callback at an abrupt common tail and keeps lexical capture boundaries',()=>{
 const body=`{if(arg0.first()){arg1("tail",function shared(){return arg2;});return 7;}
 if(arg0.second()){arg1("other");return 8;}arg1("tail",function shared(){return arg2;});return 7;}`;
 const source=ts.createSourceFile('test.js','function test(arg0,arg1,arg2)'+body,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
 const tag=(node:ts.Node):void=>{if(ts.isFunctionExpression(node))markReadableEntity(node,{key:'controlled-closure',kind:'function'});ts.forEachChild(node,tag);};tag(source);
 const fn=source.statements[0]as ts.FunctionDeclaration;
 const output=ts.createPrinter().printNode(ts.EmitHint.Unspecified,simplifyReadableBlock(fn.body!,['arg0','arg1','arg2']),source);
 assert.equal((output.match(/"tail"/g)??[]).length,1);
 for(const first of[false,true])for(const second of[false,true]){
  const execute=(text:string)=>{const log:string[]=[],flags={first(){log.push('first');return first;},second(){log.push('second');return second;}};
    const result=evaluate(text)(flags,(name:string,callback?:()=>number)=>{log.push(name);if(callback)assert.equal(callback(),19);},19);return{log,result};};
  assert.deepEqual(execute(output),execute(body),output);
 }
 const scoped=`{if(arg0){let local=1;arg1(()=>local);}else{let local=2;arg1(()=>local);}}`;
 const retained=simplifyReadableAst(scoped,['arg0','arg1']);for(const flag of[false,true]){
  let value;evaluate(retained)(flag,(read:()=>number)=>{value=read();});assert.equal(value,flag?1:2);
 }
});

test('unified copies join normal catch completions and literal builders retain initial effects',()=>{
 const bodies=[
  `{let tmp0=arg0;let phi0;if(arg1){try{arg2();phi0=tmp0;}catch(error){phi0=tmp0;}}else{phi0=tmp0;}return phi0;}`,
  `{let tmp0;try{arg2();tmp0=arg0;}catch(error){}return tmp0;}`,
  `{const tmp0=["prefix"];__ark_defineOwn(tmp0,1,arg0.value);__ark_defineOwn(tmp0,2,arg1());return tmp0;}`,
  `{const tmp0={first:arg0.value,last:null};__ark_defineOwn(tmp0,"last",arg1());return tmp0;}`,
  `{const tmp0={first:null,last:arg0.value};__ark_defineOwn(tmp0,"first",arg1());return tmp0;}`,
  `{const tmp0={first:arg0.value};__ark_defineOwn(tmp0,"first",arg1());return tmp0;}`,
 ];
 for(const[index,body]of bodies.entries()){
  const output=simplifyReadableAst(body,['arg0','arg1','arg2']);
  if(index===0)assert.doesNotMatch(output,/phi0/);if(index===2||index===3)assert.doesNotMatch(output,/__ark_defineOwn/);
  for(const fails of[false,true]){
   const execute=(source:string)=>{const log:string[]=[],object={get value(){log.push('initial');return 4;}};
    const result=evaluate(source,helpers)(object,()=>{log.push('store');return 9;},()=>{if(fails)throw Error('owned');});
    return JSON.stringify({log,result});};
   assert.equal(execute(output),execute(body),output);
  }
 }
});

test('captured argument snapshots stay before observable callee and earlier argument reads',()=>{
 const body=`{let captured=arg0;arg1.set=()=>captured=9;const tmp0=captured;arg1.method(arg1.context,tmp0);}`;
 const output=simplifyReadableAst(body,['arg0','arg1']);
 const execute=(source:string)=>{const log:unknown[]=[],object={set:()=>{},get method(){log.push('method');object.set();return function(...args:unknown[]){log.push(args);};},get context(){log.push('context');return 4;}};evaluate(source)(2,object);return JSON.stringify(log);};
 assert.equal(execute(output),execute(body));assert.match(output,/tmp0/);
});

test('post-structure conditional property choices recover optional access without moving computed keys',()=>{
 const body=`{return "prefix:"+(null!==arg0?void 0!==arg0?arg0[arg1()]:void 0:void 0);}`;
 const output=simplifyReadableAst(body,['arg0','arg1']);assert.match(output,/\?\.\[/);
 for(const value of[null,undefined,{get value(){return 3;}}]){
  const execute=(source:string)=>{let keys=0;const result=evaluate(source)(value,()=>{keys++;return 'value';});return{result,keys};};
  assert.deepEqual(execute(output),execute(body));
 }
});

test('computed method aliases fold once while saved methods remain snapshots across effects', () => {
 const source='{const tmp0=arg0["method"];return __ark_call(tmp0,arg0,[arg1()]);}';
 const output=simplifyReadableAst(source,['arg0','arg1']);
 assert.doesNotMatch(output,/__ark_call/);
 const execute=(body:string)=>{const log:string[]=[],object={get method(){log.push('get');return function(this:unknown,value:number){assert.equal(this,object);log.push('old');return value;};}};
  const result=evaluate(body,helpers)(object,()=>{log.push('arg');Object.defineProperty(object,'method',{value:()=>99});return 7;});return{log,result};};
 assert.deepEqual(execute(output),execute(source));
 const snapshot='{const tmp0=arg0["method"];arg1();return __ark_call(tmp0,arg0,[7]);}';
 assert.deepEqual(execute(simplifyReadableAst(snapshot,['arg0','arg1'])),execute(snapshot));
});

test('literal assembly crosses only a private route marker before primitive initializers', () => {
 const bodies=[
  '{let __ark_catchRoute;try{const tmp0={value:null};__ark_catchRoute=1;__ark_defineOwn(tmp0,"value",arg0.value);return tmp0;}catch(error){return __ark_catchRoute;}}',
  '{let __ark_catchRoute=0;try{const tmp0={value:arg0.initial};__ark_catchRoute=1;__ark_defineOwn(tmp0,"value",arg0.value);return tmp0;}catch(error){return __ark_catchRoute;}}',
 ];
 for(const[index,body]of bodies.entries()){
  const output=simplifyReadableAst(body,['arg0']);if(!index)assert.doesNotMatch(output,/__ark_defineOwn/);
  for(const at of['ok','initial','value']){
   const run=(text:string)=>{const events:string[]=[],target={get initial(){events.push('initial');if(at==='initial')throw 'owned';return 3;},get value(){events.push('value');if(at==='value')throw 'owned';return 7;}};
    return JSON.stringify({result:evaluate(text,helpers)(target),events});};
   assert.equal(run(output),run(body));
  }
 }
});
