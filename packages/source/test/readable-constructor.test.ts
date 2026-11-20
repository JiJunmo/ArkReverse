import assert from 'node:assert/strict';
import test from 'node:test';
import * as ts from 'typescript';
import { runInNewContext } from 'node:vm';
import { recoverReadableConstructor, recoverDerivedSuperCalls } from '../src/readable-constructor.js';
import { rewriteReadableAbi } from '../src/readable-abi.js';

const body=`const actual=Array.prototype.slice.call(arguments);let tmp0;tmp0=__ark_superSpread(Child,new.target,actual);__ark_superCorrectCall(this,1);__ark_superCorrectCall(tmp0,0);tmp0.ready=true;return tmp0;`;
function transform(input:string):string{
 const source=ts.createSourceFile('ctor.js','function ctor(arg0){'+input+'}',ts.ScriptTarget.ES2022,true,ts.ScriptKind.JS),fn=source.statements[0] as ts.FunctionDeclaration;
 const block=recoverReadableConstructor(fn.body!,fn.parameters,ts.factory.createIdentifier('Child'));
 return ts.createPrinter().printNode(ts.EmitHint.Unspecified,block,source);
}
test('native super forwarding retains actual arity, new.target, replacement objects and errors',()=>{
 const output=transform(body);assert.match(output,/super\(\.\.\.actual\)/);assert.doesNotMatch(output,/__ark_super|tmp0/);
 const Child=runInNewContext(`class Parent {constructor(...args){if(args[0]==='throw')throw args[1];if(args[0]==='replace')return {args};this.args=args;this.target=new.target;}}class Child extends Parent{constructor(arg0)${output}}\nChild`);
 assert.equal(Child.length,1);
 for(const args of [[],[1],[1,undefined,3],['replace',8]]){
  class Grandchild extends Child{}
  const value=Reflect.construct(Grandchild,args);assert.equal(JSON.stringify(value.args),JSON.stringify(args));assert.equal(value.ready,true);
  if(args[0]!=='replace'){assert.equal(value.target,Grandchild);assert.equal(Object.getPrototypeOf(value),Grandchild.prototype);}
 }
 const marker={};assert.throws(()=>new Child('throw',marker),error=>error===marker);
});

test('uncertain initialization, repeated super, mutated/captured receiver and helper shadows keep the runtime form',()=>{
 for(const candidate of [
  body.replace('const actual=', 'this.before;const actual='),
  body.replace('tmp0.ready=true;', 'tmp0={};tmp0.ready=true;'),
  body.replace('let tmp0;', 'let tmp0=observe();'),
  body.replace('tmp0.ready=true;', '[tmp0]=other;tmp0.ready=true;'),
  body.replace('tmp0.ready=true;', 'save(function(){return tmp0;});tmp0.ready=true;'),
  body.replace('tmp0.ready=true;', '__ark_superSpread(Child,new.target,actual);tmp0.ready=true;'),
  body.replace('const actual=', 'eval("tmp0");const actual='),
  body.replace('const actual=', 'const __ark_superSpread=other;const actual='),
  body.replace('__ark_superCorrectCall(this,1);',''),
 ]) assert.match(transform(candidate),/__ark_superSpread/);
});

test('forward-all super keeps actual arguments without invoking an Array iterator', () => {
 const forwarding=body.replaceAll('actual','__ark_args').replace('__ark_superSpread','__ark_superCall');
 const output=transform(forwarding);
 assert.match(output,/super\(\.\.\.arguments\)/);
 assert.doesNotMatch(output,/__ark_super|__ark_args|tmp0/);
 const Child=runInNewContext(`class Parent {constructor(){this.args=Array.prototype.slice.call(arguments);this.target=new.target;}}
 class Child extends Parent {constructor(arg0)${output}}
 Array.prototype[Symbol.iterator]=()=>{throw new Error('array iterator');};
 Child`);
 for(const args of [[],[undefined],[1,2,3]]){
  class Grandchild extends Child {}
  const value=Reflect.construct(Grandchild,args);
  assert.deepEqual(Array.from({length:value.args.length}, (_, index)=>value.args[index]),args);
  assert.equal(value.target,Grandchild);
  assert.equal(value.ready,true);
 }
 assert.match(transform(forwarding.replace('tmp0=__ark_superCall','observe();tmp0=__ark_superCall')), /__ark_superCall/);
 assert.match(transform(forwarding.replace('return tmp0;', 'observe(__ark_args);return tmp0;')), /__ark_superCall/);
});

test('derived ABI capture observes uninitialized state during super and the replacement object afterwards', () => {
 const source=ts.createSourceFile('ctor.js',`function impl(__ark_env,__ark_funcObj,__ark_newTarget,__ark_thisValue){
 let captured=__ark_thisValue;
 const callback=function(){__ark_superCorrectCall(captured,0);return captured;};
 const result=__ark_superCall(__ark_funcObj,__ark_newTarget,[true,callback]);
 __ark_superCorrectCall(captured,1);captured=result;captured.ready=true;return captured;
 }`,ts.ScriptTarget.ES2022,true,ts.ScriptKind.JS);
 const original=source.statements[0] as ts.FunctionDeclaration,self=ts.factory.createIdentifier('Child');
 const abi=rewriteReadableAbi(original,self,{derivedConstructor:true});
 const block=recoverDerivedSuperCalls(abi.body,abi.parameters,self);
 const output=ts.createPrinter().printNode(ts.EmitHint.Unspecified,block,source);
 assert.match(output,/super\(true, callback\)/);
 const factory=runInNewContext(`(replace=>{let callback;let earlyError;
 class Parent{constructor(flag,cb){callback=cb;try{cb();}catch(error){earlyError=error.name;}if(replace)return {replacement:true};}}
 const __ark_superCorrectCall=(value,mode)=>{if(mode===0&&value===undefined||mode===1&&value!==undefined)throw new ReferenceError('receiver');};
 class Child extends Parent{constructor()${output}}
 const value=new Child();return {value,captured:callback(),earlyError,Child,Parent};})`);
 for(const replace of[false,true]){
  const result=factory(replace);assert.equal(result.earlyError,'ReferenceError');assert.equal(result.captured,result.value);
  assert.equal(result.value.ready,true);assert.equal(result.value.replacement,replace?true:undefined);
  if(!replace)assert.ok(result.value instanceof result.Child);
 }
});
