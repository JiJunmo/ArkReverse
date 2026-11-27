import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import test from 'node:test';
import {renderReadableSourceFile,renderReadableSource,renderReadableFunction,extractFunctionSource,readableSourceMetadata,restoreReadableSource} from '../src/index.js';
import type {SourceFileSummary,SourceFunctionSummary} from '../src/source-project.js';

const fn:SourceFunctionSummary={id:'probe',entityId:'1',displayName:'probe',emittedName:'__ark_impl_1',status:'catalogued',reasons:[],blocks:null,operations:null,instructions:1,opaqueOperations:null,sourceFileId:'file',sourcePath:'file.js',symbolName:'probe',qualifiedName:'probe',memberKind:'top-level',sourceLine:null,className:null};
const file:SourceFileSummary={id:'file',path:'file.js',name:'file.js',moduleName:'Lfile;',pathEvidence:'module',imports:[],exports:[],classes:[],functions:[fn],internalFunctions:[],functionCount:1};
const raw=(body:string)=>`function __ark_impl_1(__ark_env,__ark_funcObj,__ark_newTarget,__ark_thisValue,arg0) ${body}`;
const evaluate=(text:string,name:string)=>runInNewContext(text+'\n'+name,{}, {timeout:500});

test('AST pipeline translates parameter references without renaming properties, object keys or regex literals',()=>{
 for(const body of ['{return arg0.__ark_thisValue;}','{return arg0.__ark_funcObj;}','{return /__ark_thisValue/.test(arg0);}','{return /}/.test(arg0);}', '{return {__ark_thisValue, text:"__ark_thisValue"};}']){
  const original=evaluate(raw(body),'__ark_impl_1'),text=renderReadableSourceFile(file,raw(body)),readable=evaluate(text,'probe');
  for(const value of [{__ark_thisValue:7,this:9,__ark_funcObj:8,probe:10},'this','__ark_thisValue','}']){
   const receiver={value:3},expected=original(null,original,null,receiver,value),actual=readable.call(receiver,value);
   assert.equal(JSON.stringify(actual),JSON.stringify(expected),text);
  }
 }
});

test('AST pipeline preserves template text and visits template expression references',()=>{
 for(const body of ['{return `${__ark_thisValue.value}`;}','{return `text\ntmp0 = void 0;\ntmp1 = tmp0;\nphi0 = tmp1;\nend`;}']){
  const original=evaluate(raw(body),'__ark_impl_1'),text=renderReadableSourceFile(file,raw(body)),readable=evaluate(text,'probe'),receiver={value:8};
  assert.equal(readable.call(receiver),original(null,original,null,receiver));
 }
});

test('AST pipeline preserves repeated effectful conditions independent of layout or helper words in strings',()=>{
 const core='let phi0;\nif (arg0()) {\n    phi0 = arg0();\n}\nelse {\n    phi0 = 9;\n}\nreturn phi0;';
 for(const marker of ['', 'const text="__ark_dispatchState";', '/* __ark_objectFromBuffer */'])for(const body of ['{\n'+marker+core+'\n}','{'+marker+core.replaceAll('\n','')+'}']){
  const original=evaluate(raw(body),'__ark_impl_1'),text=renderReadableSourceFile(file,raw(body)),readable=evaluate(text,'probe');
  const run=(call:Function)=>{let calls=0;const value=call(()=>++calls===1?true:false);return {value,calls}};
  assert.deepEqual(run((value:unknown)=>readable(value)),run((value:unknown)=>original(null,original,null,null,value)),text);
 }
});

test('AST pipeline respects shadowed parameters, captured ABI references and writable ABI parameters',()=>{
 for(const body of ['{function inner(__ark_thisValue){return __ark_thisValue;}return inner(arg0);}',
  '{function inner(){return __ark_thisValue.value;}return inner.call({value:99});}',
  '{const C=class{value=__ark_thisValue.value;};return new C().value;}',
  '{const C=class __ark_thisValue{static value=__ark_thisValue;};return C.value===C;}',
  '{__ark_thisValue={value:4};return __ark_thisValue.value;}']){
  const original=evaluate(raw(body),'__ark_impl_1'),text=renderReadableSourceFile(file,raw(body)),readable=evaluate(text,'probe'),receiver={value:8};
  assert.equal(readable.call(receiver,7),original(null,original,null,receiver,7),text);
 }
});

test('AST pipeline does not treat shadowed helper functions as runtime intrinsics',()=>{
 const source=raw('{const __ark_construct=()=>"custom";return __ark_construct(arg0,[]);}');
 const text=renderReadableSourceFile(file,source);assert.equal(evaluate(text,'probe')(()=>{throw Error('wrong constructor')}),'custom');
 const child={...fn,id:'child',emittedName:'__ark_impl_child',symbolName:'callback',memberKind:'anonymous' as const};
 const scoped={...file,internalFunctions:[child],functionCount:2};
 const runtime=raw('{const __ark_createClosure=()=>33;return __ark_createClosure("child",__ark_env,"callback",0);}')+'\nfunction __ark_impl_child(){return 99;}';
 const rendered=renderReadableSource(scoped,runtime);assert.equal(rendered.scopes.find(f=>f.entityKey==='child')?.placement,'independent');
 assert.equal(runInNewContext(rendered.text+'\nprobe()',{__ark_env:null}),33);
});

test('AST forwarding uses declaration identity across class and block shadows',()=>{
 for(const body of ['{const tmp0=arg0;{class tmp0{}return tmp0;}}','{const tmp0=arg0;{let tmp0=9;return tmp0;}}']){
  const text=renderReadableSourceFile(file,raw(body)),result=evaluate(text,'probe')(7);
  if(body.includes('class')){assert.equal(typeof result,'function');assert.equal(result.name,'tmp0');}else assert.equal(result,9);
 }
});

test('AST pipeline shares file/function rewriting and keeps parsing independent from optimization rounds',()=>{
 const chain='{const tmp0=arg0;'+Array.from({length:127},(_,index)=>`const tmp${index+1}=tmp${index};`).join('')+'return tmp127;}';
 const source=raw(chain),rendered=renderReadableSource(file,source);
 assert.equal(rendered.metrics.inputParses,1);assert.equal(rendered.metrics.finalParses,1);assert.equal(rendered.metrics.filePrints,1);assert.ok(rendered.metrics.optimizationRounds>1);
 assert.equal(evaluate(rendered.text,'probe')(7),7);const range=rendered.functionRanges.get(fn.id)!;
 assert.equal(renderReadableFunction(fn,source),rendered.text.slice(range.start,range.end));
 const regex=raw('{return /}/.test(arg0);}')+'\nfunction unrelated(){return 9;}';
 assert.equal(extractFunctionSource(regex,fn.emittedName),raw('{return /}/.test(arg0);}'));
});

test('source declarations cannot shadow the real runtime helper namespace',()=>{
 const input='const __ark_hole=Symbol("hole");\n'+raw('{return __ark_hole;}');
 const result=renderReadableSource(file,input,new Map([[fn.id,'__ark_hole']]));
 assert.match(result.text,/function __ark_hole_2/);
 const range=result.functionRanges.get(fn.id)!;
 const value=runInNewContext(input+'\n'+result.text.slice(range.start,range.end)+'\n__ark_hole_2()');assert.equal(typeof value,'symbol');
});

test('AST emission preserves readable Unicode names, strings and UTF-16 entity ranges',()=>{
 const input=raw('{return "中文😀";}'),name='调查中文𐐀',result=renderReadableSource(file,input,new Map([[fn.id,name]]));
 assert.ok(result.text.includes('function '+name));assert.ok(result.text.includes('"中文😀"'));
 const range=result.functionRanges.get(fn.id)!;assert.ok(result.text.slice(range.start,range.end).startsWith('function '+name));
 assert.equal(evaluate(result.text,name)(),'中文😀');
});

test('optional-chain recovery preserves guarded temporaries observed outside the region',()=>{
 const body=`{
  let tmp0=7, phi0;
  if(null!==arg0){
   if(void 0!==arg0){
    tmp0=arg0.parameters;
    if(null!==tmp0){
     if(void 0!==tmp0){phi0=tmp0.dispatcherName;}else{phi0=void 0;}
    }else{phi0=void 0;}
   }else{phi0=void 0;}
  }else{phi0=void 0;}
  return [phi0,tmp0];
 }`;
 const original=evaluate(raw(body),'__ark_impl_1'),text=renderReadableSourceFile(file,raw(body)),readable=evaluate(text,'probe');
 for(const nullish of [null,undefined]){
  assert.equal(JSON.stringify(readable(nullish)),JSON.stringify(original(null,original,null,null,nullish)),text);
 }
 const run=(candidate:Function)=>{
  const events:string[]=[],nested={get dispatcherName(){events.push('name');return 'Dispatcher'}};
  const result=candidate({get parameters(){events.push('parameters');return nested}});
  return {events,first:result[0],same:result[1]===nested};
 };
 assert.deepEqual(run(readable),run((value:unknown)=>original(null,original,null,null,value)),text);
});

test('readableSourceMetadata preserves omittedEntityKeys and formats multiline strings with exact semantics',()=>{
 const payload='(function() {\n  const x = `hello ${name}\\n`;\n  return window.fetch(x);\n})();\n';
 const input=raw(`{return ${JSON.stringify(payload)};}`);
 const rendered=renderReadableSource(file,input);
 assert.ok(rendered.text.includes('`(function() {\n'),rendered.text);
 assert.equal(evaluate(rendered.text,'probe')(),payload);
 const withOmitted={...rendered,omittedEntityKeys:new Set([fn.id])};
 const meta=readableSourceMetadata(withOmitted);
 assert.deepEqual(meta.omittedEntityKeys,[fn.id]);
 const restored=restoreReadableSource(rendered.text,meta);
 assert.equal(restored.omittedEntityKeys?.has(fn.id),true);
});
