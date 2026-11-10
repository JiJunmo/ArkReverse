import assert from 'node:assert/strict';
import test from 'node:test';
import * as ts from 'typescript';
import { runInNewContext } from 'node:vm';
import { recoverReadableConstructor } from '../src/readable-constructor.js';

const body=`const actual=Array.prototype.slice.call(arguments);let tmp0;tmp0=__ark_superSpread(Child,new.target,actual);__ark_superCorrectCall(this,1);__ark_superCorrectCall(tmp0,0);tmp0.ready=true;return tmp0;`;
function transform(input:string):string{
 const source=ts.createSourceFile('ctor.js','function ctor(arg0){'+input+'}',ts.ScriptTarget.ES2022,true,ts.ScriptKind.JS),fn=source.statements[0] as ts.FunctionDeclaration;
 const block=recoverReadableConstructor(fn.body!,fn.parameters,ts.factory.createIdentifier('Child'));
 return ts.createPrinter().printNode(ts.EmitHint.Unspecified,block,source);
}
test('M3 native super forwarding retains actual arity, new.target, replacement objects and errors',()=>{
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

test('M3 uncertain initialization, repeated super, mutated/captured receiver and helper shadows keep the runtime form',()=>{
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
