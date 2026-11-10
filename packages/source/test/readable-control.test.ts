import assert from 'node:assert/strict';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {simplifyReadableAst} from '../src/readable-transforms.js';

test('truth tests normalize negation without changing value contexts or evaluating a property twice', () => {
 const body = '{ if (!!!arg0.param) return !!arg1; return (!!arg0.next ? 1 : 0); }';
 const output = simplifyReadableAst(body, ['arg0', 'arg1']);
 assert.match(output, /if \(!arg0\.param\)/);
 assert.match(output, /arg0\.next \? 1 : 0/);
 assert.match(output, /return !!arg1/);
 const original = runInNewContext(`(function(arg0,arg1)${body})`);
 const readable = runInNewContext(`(function(arg0,arg1)${output})`);
 for (const run of [original, readable]) {
  const reads: string[] = [];
  assert.equal(run({ get param() { reads.push('param'); return 0; } }, 'value'), true);
  assert.equal(run({ get param() { reads.push('param'); return 1; }, get next() { reads.push('next'); return 0; } }), 0);
  assert.deepEqual(reads, ['param', 'param', 'next']);
  const error = {};
  assert.throws(() => run({ get param() { throw error; } }), value => value === error);
 }
});

test('discarding an unread assignment retains writes performed by its right side', () => {
 for (const [body, argument] of [
  ['{ let tmp0; let tmp1 = 0; tmp0 = (tmp1 = 1); return tmp1; }', 8],
  ['{ let tmp0; tmp0 = (arg0 = 1); return arg0; }', 8],
  ['{ let tmp0; let tmp1 = 0; try { tmp0 = (tmp1 = 1); } finally { return tmp1; } }', 8],
 ] as const) {
  const output = simplifyReadableAst(body, ['arg0']);
  assert.equal(runInNewContext(`(function(arg0)${output})`)(argument), 1, output);
 }
});

test('M2 guard cleanup keeps repeated headers, outer transfers, scopes and exact exception identity',()=>{
 const body=`{let result=0;outer:while(true){if(!test()){break outer;}else{let value=read();if(value<0){continue outer;}else{result+=value;}}continue outer;}return result;}`;
 const text=simplifyReadableAst(body,['test','read']);assert.doesNotMatch(text,/else/);assert.match(text,/while \(/);
 const original=runInNewContext(`(function(test,read)${body})`),restored=runInNewContext(`(function(test,read)${text})`);
 for(const fn of [original,restored]){
  const events:string[]=[],values=[-1,2,3];let count=0;
  assert.equal(fn(()=>{events.push('test');return count++<3;},()=>{events.push('read');return values.shift();}),5);
  assert.deepEqual(events,['test','read','test','read','test','read','test']);
  const marker={};assert.throws(()=>fn(()=>{throw marker;},()=>assert.fail()),error=>error===marker);
 }
});

test('M2 an observable header stays inside its loop and abrupt else blocks retain declarations',()=>{
 const body=`{let count=0;loop:while(true){const condition=test();if(condition){count+=1;}else{break loop;}continue loop;}if(count){return count;}else{let count=7;return count;}}`;
 const output=simplifyReadableAst(body,['test']);
 const fn=runInNewContext(`(function(test)${output})`);let count=0;assert.equal(fn(()=>count++<2),2);assert.equal(count,3);
 assert.equal(fn(()=>false),7);assert.match(output,/while \(true\)/);
});

test('M2 loop guard motion preserves the lexical binding and its uninitialized state',()=>{
 const output=simplifyReadableAst(`{while(true){if(arg0){break;}let arg0=7;return arg0;}}`,['arg0']);
 const fn=runInNewContext(`(function(arg0)${output})`);
 assert.throws(()=>fn(false),error=>(error as Error).name==='ReferenceError');
});

test('M4 counted loop keeps its counter visible after exit and does not change continue semantics',()=>{
 const body=`{let i;i=0;while(i<limit){visit(i);i=i+1;}return i;}`;
 const output=simplifyReadableAst(body,['limit','visit']);
 assert.match(output,/for \(i = 0; i < limit; i = i \+ 1\)/);
 const fn=runInNewContext(`(function(limit,visit)${output})`), events:number[]=[];
 assert.equal(fn(3,(i:number)=>events.push(i)),3);assert.deepEqual(events,[0,1,2]);
 const continued=body.replace('visit(i);','if(visit(i))continue;');
 assert.doesNotMatch(simplifyReadableAst(continued,['limit','visit']),/for \(/);
});
